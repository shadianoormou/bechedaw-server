import { Router } from "express";
import { z } from "zod";
import Stripe from "stripe";
import { ObjectId } from "mongodb";
import { env } from "../config/env.js";
import { db } from "../db/mongo.js";
import { authenticate, allowRoles } from "../middleware/auth.js";
import { asyncRoute, HttpError, parseBody } from "../utils/http.js";

export const ordersRouter = Router();
ordersRouter.use(authenticate);

ordersRouter.get("/", asyncRoute(async (req, res) => {
  const userId = idOf(req.authUser!);
  const filter = req.authUser!.role === "admin" ? {} : { $or: [{ buyerId: userId }, { sellerId: userId }] };
  const rows = await db().collection("orders").find(filter).sort({ createdAt: -1 }).limit(200).toArray();
  res.json({ success: true, data: rows });
}));

ordersRouter.get("/:id", asyncRoute(async (req, res) => {
  const id = parseId(req.params.id);
  const order = await db().collection("orders").findOne({ _id: id });
  if (!order) throw new HttpError(404, "Order not found.");
  if (req.authUser!.role !== "admin" && order.buyerId !== idOf(req.authUser!) && order.sellerId !== idOf(req.authUser!)) throw new HttpError(403, "You cannot view this order.");
  const [listing, payment, review] = await Promise.all([
    db().collection("listings").findOne({ _id: parseId(order.listingId) }),
    db().collection("payments").findOne({ orderId: id.toString() }),
    db().collection("reviews").findOne({ orderId: id.toString() }),
  ]);
  res.json({ success: true, data: { ...order, listing, payment, review } });
}));

ordersRouter.post("/checkout", allowRoles("user", "seller"), asyncRoute(async (req, res) => {
  if (!env.STRIPE_SECRET_KEY) throw new HttpError(503, "Checkout is not configured yet. Add STRIPE_SECRET_KEY to the server environment.");
  const body = parseBody(z.object({ listingId: z.string().min(1), shippingAddress: z.string().trim().min(8).max(400) }), req.body);
  if (!ObjectId.isValid(body.listingId)) throw new HttpError(400, "Invalid listing id.");
  const listingId = new ObjectId(body.listingId);
  const listing = await db().collection("listings").findOne({ _id: listingId, status: { $in: ["approved", "active"] }, deletedAt: { $exists: false } });
  if (!listing) throw new HttpError(404, "This listing is no longer available.");
  const buyerId = idOf(req.authUser!);
  if (buyerId === String(listing.sellerId)) throw new HttpError(400, "You cannot purchase your own listing.");
  const openOrder = await db().collection("orders").findOne({ buyerId, listingId: listingId.toString(), paymentStatus: "unpaid", status: "pending" });
  if (openOrder) throw new HttpError(409, "You already have an unpaid order for this listing.");

  const now = new Date();
  const orderResult = await db().collection("orders").insertOne({
    buyerId, sellerId: String(listing.sellerId), listingId: listingId.toString(), amount: Number(listing.price),
    status: "pending", paymentStatus: "unpaid", shippingAddress: body.shippingAddress, createdAt: now, updatedAt: now,
  });
  const orderId = orderResult.insertedId.toString();
  const stripe = new Stripe(env.STRIPE_SECRET_KEY);
  try {
    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      line_items: [{ quantity: 1, price_data: { currency: "bdt", unit_amount: Math.round(Number(listing.price) * 100), product_data: { name: String(listing.title), description: String(listing.location) } } }],
      metadata: { orderId },
      success_url: `${env.FRONTEND_ORIGIN}/payment/success?session_id={CHECKOUT_SESSION_ID}&order_id=${orderId}`,
      cancel_url: `${env.FRONTEND_ORIGIN}/payment/cancel?order_id=${orderId}`,
    }, { idempotencyKey: `checkout-${orderId}` });
    await db().collection("payments").updateOne(
      { orderId },
      { $setOnInsert: { orderId, transactionId: session.id, amount: Number(listing.price), method: "stripe", status: "pending", gatewayResponse: { checkoutSessionId: session.id }, createdAt: now } },
      { upsert: true },
    );
    res.status(201).json({ success: true, data: { orderId, checkoutUrl: session.url } });
  } catch (error) {
    await db().collection("orders").updateOne({ _id: orderResult.insertedId, paymentStatus: "unpaid" }, { $set: { status: "cancelled", updatedAt: new Date() } });
    throw error;
  }
}));

ordersRouter.patch("/:id/status", asyncRoute(async (req, res) => {
  const id = parseId(req.params.id);
  const body = parseBody(z.object({ status: z.enum(["shipped", "delivered", "cancelled"]) }), req.body);
  const order = await db().collection("orders").findOne({ _id: id });
  if (!order) throw new HttpError(404, "Order not found.");
  const currentUserId = idOf(req.authUser!);
  const isBuyer = order.buyerId === currentUserId;
  const isSeller = order.sellerId === currentUserId && req.authUser!.role === "seller" && req.authUser!.sellerStatus === "approved";
  if (req.authUser!.role !== "admin" && !isBuyer && !isSeller) throw new HttpError(403, "You cannot update this order.");
  if (body.status === "shipped" && !isSeller) throw new HttpError(403, "Only the seller can mark an order as shipped.");
  if (body.status === "delivered" && !isBuyer) throw new HttpError(403, "Only the buyer can confirm delivery.");
  if ((body.status === "shipped" || body.status === "delivered") && order.paymentStatus !== "paid") throw new HttpError(409, "Only paid orders can move through delivery.");
  const allowed = body.status === "shipped" ? order.status === "confirmed" : body.status === "delivered" ? order.status === "shipped" : order.status === "pending";
  if (!allowed) throw new HttpError(409, "This order cannot move to that status.");
  await db().collection("orders").updateOne({ _id: id }, { $set: { status: body.status, updatedAt: new Date() } });
  const notifyUserId = body.status === "shipped" ? order.buyerId : order.sellerId;
  await db().collection("notifications").insertOne({ userId: notifyUserId, title: `Order ${body.status}`, message: `Order ${id} is now ${body.status}.`, type: "order", referenceId: id.toString(), read: false, createdAt: new Date() });
  res.json({ success: true, message: `Order marked ${body.status}.` });
}));

ordersRouter.get("/:id/review", asyncRoute(async (req, res) => {
  const id = parseId(req.params.id).toString();
  const order = await db().collection("orders").findOne({ _id: new ObjectId(id), buyerId: idOf(req.authUser!) });
  if (!order) throw new HttpError(404, "Order not found.");
  const review = await db().collection("reviews").findOne({ orderId: id });
  res.json({ success: true, data: review });
}));

ordersRouter.post("/:id/review", allowRoles("user", "seller"), asyncRoute(async (req, res) => {
  const id = parseId(req.params.id).toString();
  const body = parseBody(z.object({ rating: z.number().int().min(1).max(5), comment: z.string().trim().min(10).max(1000) }), req.body);
  const order = await db().collection("orders").findOne({ _id: new ObjectId(id), buyerId: idOf(req.authUser!), status: "delivered" });
  if (!order) throw new HttpError(409, "A review is available only for your delivered orders.");
  const existing = await db().collection("reviews").findOne({ orderId: id });
  if (existing) throw new HttpError(409, "This order already has a review.");
  const listing = await db().collection("listings").findOne({ _id: parseId(String(order.listingId)) });
  await db().collection("reviews").insertOne({ orderId: id, reviewerId: idOf(req.authUser!), sellerId: String(order.sellerId), listingId: String(order.listingId), rating: body.rating, comment: body.comment, createdAt: new Date() });
  await db().collection("notifications").insertOne({ userId: String(order.sellerId), title: "New buyer review", message: `A buyer rated ${listing?.title ?? "your listing"}.`, type: "review", referenceId: id, read: false, createdAt: new Date() });
  res.status(201).json({ success: true, message: "Review submitted." });
}));

function parseId(value: string | string[] | undefined) { if (typeof value !== "string" || !ObjectId.isValid(value)) throw new HttpError(400, "Invalid id."); return new ObjectId(value); }
function idOf(user: { id?: string; _id?: ObjectId }) { return user.id ?? user._id?.toString() ?? ""; }

import { createSslSession } from "../services/sslcommerz.js";
import { randomBytes } from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import { stripeGateway } from "../services/stripe.js";
import { ObjectId } from "mongodb";
import { env } from "../config/env.js";
import { db } from "../db/mongo.js";
import { authenticate, allowRoles } from "../middleware/auth.js";
import { sendUserEmail } from "../services/email.js";
import { asyncRoute, HttpError, parseBody } from "../utils/http.js";

export const ordersRouter = Router();
ordersRouter.use(authenticate);

ordersRouter.get(
  "/",
  asyncRoute(async (req, res) => {
    const userId = idOf(req.authUser!);
    const filter =
      req.authUser!.role === "admin"
        ? {}
        : req.query.view === "sales" && req.authUser!.role === "seller"
          ? { sellerId: userId }
          : { buyerId: userId };
    const rows = await db()
      .collection("orders")
      .find(filter)
      .sort({ createdAt: -1 })
      .limit(200)
      .toArray();
    const data = await Promise.all(
      rows.map(async (row) => ({
        ...row,
        listing: await db()
          .collection("listings")
          .findOne({ _id: parseId(String(row.listingId)) }),
      })),
    );
    res.json({ success: true, data });
  }),
);

ordersRouter.get(
  "/:id",
  asyncRoute(async (req, res) => {
    const id = parseId(req.params.id);
    const order = await db().collection("orders").findOne({ _id: id });
    if (!order) throw new HttpError(404, "Order not found.");
    if (
      req.authUser!.role !== "admin" &&
      order.buyerId !== idOf(req.authUser!) &&
      order.sellerId !== idOf(req.authUser!)
    )
      throw new HttpError(403, "You cannot view this order.");
    const [listing, payment, review] = await Promise.all([
      db()
        .collection("listings")
        .findOne({ _id: parseId(order.listingId) }),
      db().collection("payments").findOne({ orderId: id.toString() }),
      db().collection("reviews").findOne({ orderId: id.toString() }),
    ]);
    res.json({
      success: true,
      data: {
        ...order,
        listing,
        payment,
        review,
        viewerIsBuyer: order.buyerId === idOf(req.authUser!),
      },
    });
  }),
);

ordersRouter.post(
  "/checkout",
  allowRoles("user", "seller"),
  asyncRoute(async (req, res) => {
    const ssl = env.PAYMENT_PROVIDER === "sslcommerz-sandbox";
    const stripe = ssl ? null : stripeGateway();
    const body = parseBody(
      z.object({
        listingId: z.string().min(1),
        shippingAddress: z.string().trim().min(8).max(400),
      }),
      req.body,
    );
    const listingId = parseId(body.listingId);
    const buyerId = idOf(req.authUser!);
    const openOrder = await db().collection("orders").findOne({
      buyerId,
      listingId: body.listingId,
      paymentStatus: "unpaid",
      status: "pending",
    });
    if (
      ssl &&
      openOrder?.checkoutUrl &&
      Number(openOrder.checkoutExpiresAt) > Date.now()
    )
      return res.json({
        success: true,
        data: {
          orderId: String(openOrder._id),
          checkoutUrl: openOrder.checkoutUrl,
        },
      });
    if (stripe && openOrder?.checkoutSessionId) {
      const session = await stripe.checkout.sessions.retrieve(
        String(openOrder.checkoutSessionId),
      );
      if (session.status === "open" && session.url)
        return res.json({
          success: true,
          data: { orderId: String(openOrder._id), checkoutUrl: session.url },
        });
    }
    const orderObjectId = new ObjectId();
    const orderId = orderObjectId.toString();
    const listing = await db()
      .collection("listings")
      .findOneAndUpdate(
        {
          _id: listingId,
          status: { $in: ["approved", "active"] },
          sellerId: { $ne: buyerId },
          sellerSuspended: { $ne: true },
          deletedAt: { $exists: false },
          $or: [
            { reservedOrderId: { $exists: false } },
            { reservedUntil: { $lt: new Date() } },
          ],
        },
        {
          $set: {
            reservedOrderId: orderId,
            reservedUntil: new Date(Date.now() + 35 * 60_000),
          },
        },
        { returnDocument: "after" },
      );
    if (!listing)
      throw new HttpError(
        409,
        "This listing is unavailable, already being checked out, or belongs to you.",
      );
    const now = new Date();
    const orderResult = await db()
      .collection("orders")
      .insertOne({
        _id: orderObjectId,
        buyerId,
        sellerId: String(listing.sellerId),
        listingId: listingId.toString(),
        amount: Number(listing.price),
        status: "pending",
        paymentStatus: "unpaid",
        shippingAddress: body.shippingAddress,
        paymentMethod: env.PAYMENT_PROVIDER,
        createdAt: now,
        updatedAt: now,
      });

    try {
      if (ssl) {
        const callbackToken = randomBytes(32).toString("base64url");
        const session = await createSslSession({
          orderId,
          amount: Number(listing.price),
          title: String(listing.title),
          callbackToken,
        });
        await db()
          .collection("orders")
          .updateOne(
            { _id: orderObjectId },
            {
              $set: {
                checkoutSessionId: session.id,
                checkoutUrl: session.url,
                checkoutExpiresAt: Date.now() + 30 * 60_000,
                callbackToken,
              },
            },
          );
        await db()
          .collection("payments")
          .insertOne({
            orderId,
            transactionId: session.id,
            amount: Number(listing.price),
            method: "sslcommerz-sandbox",
            status: "pending",
            gatewayResponse: { checkoutSessionId: session.id },
            createdAt: now,
          });
        return res
          .status(201)
          .json({
            success: true,
            data: { orderId, checkoutUrl: session.url, testMode: true },
          });
      }
      const session = await stripe!.checkout.sessions.create(
        {
          mode: "payment",
          line_items: [
            {
              quantity: 1,
              price_data: {
                currency: "bdt",
                unit_amount: Math.round(Number(listing.price) * 100),
                product_data: {
                  name: String(listing.title),
                  description: String(listing.location),
                },
              },
            },
          ],
          metadata: { orderId },
          expires_at: Math.floor(Date.now() / 1000) + 30 * 60,
          success_url: `${env.FRONTEND_ORIGIN}/payment/success?session_id={CHECKOUT_SESSION_ID}&order_id=${orderId}`,
          cancel_url: `${env.FRONTEND_ORIGIN}/payment/cancel?order_id=${orderId}`,
        },
        { idempotencyKey: `checkout-${orderId}` },
      );
      await db()
        .collection("orders")
        .updateOne(
          { _id: orderObjectId },
          { $set: { checkoutSessionId: session.id } },
        );
      await db()
        .collection("payments")
        .updateOne(
          { orderId },
          {
            $setOnInsert: {
              orderId,
              transactionId: session.id,
              amount: Number(listing.price),
              method: "stripe",
              status: "pending",
              gatewayResponse: { checkoutSessionId: session.id },
              createdAt: now,
            },
          },
          { upsert: true },
        );
      res
        .status(201)
        .json({ success: true, data: { orderId, checkoutUrl: session.url } });
    } catch (error) {
      await db()
        .collection("orders")
        .updateOne(
          { _id: orderResult.insertedId, paymentStatus: "unpaid" },
          { $set: { status: "cancelled", updatedAt: new Date() } },
        );
      await db()
        .collection("listings")
        .updateOne(
          { _id: listingId, reservedOrderId: orderId },
          { $unset: { reservedOrderId: "", reservedUntil: "" } },
        );
      throw error;
    }
  }),
);

ordersRouter.patch(
  "/:id/status",
  asyncRoute(async (req, res) => {
    const id = parseId(req.params.id);
    const body = parseBody(
      z.object({ status: z.enum(["shipped", "delivered", "cancelled"]) }),
      req.body,
    );
    const order = await db().collection("orders").findOne({ _id: id });
    if (!order) throw new HttpError(404, "Order not found.");
    const currentUserId = idOf(req.authUser!);
    const isBuyer = order.buyerId === currentUserId;
    const isSeller =
      order.sellerId === currentUserId &&
      req.authUser!.role === "seller" &&
      req.authUser!.sellerStatus === "approved";
    if (req.authUser!.role !== "admin" && !isBuyer && !isSeller)
      throw new HttpError(403, "You cannot update this order.");
    if (body.status === "shipped" && !isSeller)
      throw new HttpError(403, "Only the seller can mark an order as shipped.");
    if (body.status === "delivered" && !isBuyer && !isSeller)
      throw new HttpError(
        403,
        "Only the buyer or the approved seller can confirm delivery.",
      );
    if (
      (body.status === "shipped" || body.status === "delivered") &&
      order.paymentStatus !== "paid"
    )
      throw new HttpError(409, "Only paid orders can move through delivery.");
    const allowed =
      body.status === "shipped"
        ? order.status === "confirmed"
        : body.status === "delivered"
          ? order.status === "shipped"
          : order.status === "pending";
    if (!allowed)
      throw new HttpError(409, "This order cannot move to that status.");
    if (
      body.status === "cancelled" &&
      order.checkoutSessionId &&
      order.paymentMethod !== "sslcommerz-sandbox"
    )
      await stripeGateway().checkout.sessions.expire(
        String(order.checkoutSessionId),
      );
    const updated = await db()
      .collection("orders")
      .updateOne(
        { _id: id, status: order.status },
        { $set: { status: body.status, updatedAt: new Date() } },
      );
    if (!updated.modifiedCount)
      throw new HttpError(409, "The order has changed. Reload and try again.");
    if (body.status === "cancelled")
      await db()
        .collection("listings")
        .updateOne(
          {
            _id: parseId(String(order.listingId)),
            reservedOrderId: String(id),
          },
          { $unset: { reservedOrderId: "", reservedUntil: "" } },
        );
    const notifyUserId =
      body.status === "shipped" ? order.buyerId : order.sellerId;
    await db()
      .collection("notifications")
      .insertOne({
        userId: notifyUserId,
        title: `Order ${body.status}`,
        message: `Order ${id} is now ${body.status}.`,
        type: "order",
        referenceId: id.toString(),
        read: false,
        createdAt: new Date(),
      });
    const statusEmail =
      body.status === "shipped"
        ? {
            userId: order.buyerId,
            subject: `Your Bechedaw order ${id} has shipped`,
            text: `Order ${id} has been shipped by the seller. You will receive another update when delivery is confirmed.`,
          }
        : body.status === "delivered"
          ? {
              userId: order.buyerId,
              subject: `Your Bechedaw order ${id} was delivered`,
              text: `Order ${id} was marked delivered. You can now leave a review from your dashboard.`,
            }
          : {
              userId: order.sellerId,
              subject: `Bechedaw order ${id} was cancelled`,
              text: `Order ${id} was cancelled and the listing reservation was released.`,
            };
    await sendUserEmail(statusEmail.userId, {
      subject: statusEmail.subject,
      text: statusEmail.text,
    }).catch(() => false);
    res.json({ success: true, message: `Order marked ${body.status}.` });
  }),
);

ordersRouter.get(
  "/:id/review",
  asyncRoute(async (req, res) => {
    const id = parseId(req.params.id).toString();
    const order = await db()
      .collection("orders")
      .findOne({ _id: new ObjectId(id), buyerId: idOf(req.authUser!) });
    if (!order) throw new HttpError(404, "Order not found.");
    const review = await db().collection("reviews").findOne({ orderId: id });
    res.json({ success: true, data: review });
  }),
);

ordersRouter.post(
  "/:id/review",
  allowRoles("user", "seller"),
  asyncRoute(async (req, res) => {
    const id = parseId(req.params.id).toString();
    const body = parseBody(
      z.object({
        rating: z.number().int().min(1).max(5),
        comment: z.string().trim().min(10).max(1000),
      }),
      req.body,
    );
    const order = await db()
      .collection("orders")
      .findOne({
        _id: new ObjectId(id),
        buyerId: idOf(req.authUser!),
        status: "delivered",
      });
    if (!order)
      throw new HttpError(
        409,
        "A review is available only for your delivered orders.",
      );
    const existing = await db().collection("reviews").findOne({ orderId: id });
    if (existing) throw new HttpError(409, "This order already has a review.");
    const listing = await db()
      .collection("listings")
      .findOne({ _id: parseId(String(order.listingId)) });
    await db()
      .collection("reviews")
      .insertOne({
        orderId: id,
        reviewerId: idOf(req.authUser!),
        sellerId: String(order.sellerId),
        listingId: String(order.listingId),
        rating: body.rating,
        comment: body.comment,
        createdAt: new Date(),
      });
    await db()
      .collection("notifications")
      .insertOne({
        userId: String(order.sellerId),
        title: "New buyer review",
        message: `A buyer rated ${listing?.title ?? "your listing"}.`,
        type: "review",
        referenceId: id,
        read: false,
        createdAt: new Date(),
      });
    res.status(201).json({ success: true, message: "Review submitted." });
  }),
);

function parseId(value: string | string[] | undefined) {
  if (typeof value !== "string" || !ObjectId.isValid(value))
    throw new HttpError(400, "Invalid id.");
  return new ObjectId(value);
}
function idOf(user: { id?: string; _id?: ObjectId }) {
  return user.id ?? user._id?.toString() ?? "";
}

import { Router, type Request, type Response } from "express";
import Stripe from "stripe";
import { ObjectId } from "mongodb";
import { env } from "../config/env.js";
import { db } from "../db/mongo.js";
import { authenticate } from "../middleware/auth.js";
import { asyncRoute, HttpError } from "../utils/http.js";

export const paymentsRouter = Router();
paymentsRouter.use(authenticate);

paymentsRouter.get("/:orderId", asyncRoute(async (req, res) => {
  const rawOrderId = req.params.orderId;
  if (typeof rawOrderId !== "string" || !ObjectId.isValid(rawOrderId)) throw new HttpError(400, "Invalid order id.");
  const orderId = rawOrderId;
  const order = await db().collection("orders").findOne({ _id: new ObjectId(orderId) });
  if (!order) throw new HttpError(404, "Order not found.");
  if (req.authUser!.role !== "admin" && order.buyerId !== idOf(req.authUser!) && order.sellerId !== idOf(req.authUser!)) throw new HttpError(403, "You cannot view this payment.");
  const payment = await db().collection("payments").findOne({ orderId });
  res.json({ success: true, data: payment });
}));

export async function stripeWebhook(req: Request, res: Response) {
  if (!env.STRIPE_SECRET_KEY || !env.STRIPE_WEBHOOK_SECRET) return res.status(503).json({ success: false, message: "Stripe webhook is not configured." });
  const signature = req.header("stripe-signature");
  if (!signature || !Buffer.isBuffer(req.body)) return res.status(400).send("Missing Stripe signature or raw request body.");
  const stripe = new Stripe(env.STRIPE_SECRET_KEY);
  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(req.body, signature, env.STRIPE_WEBHOOK_SECRET);
  } catch (error) {
    console.warn("Stripe webhook signature rejected", error instanceof Error ? error.message : "unknown error");
    return res.status(400).send("Invalid webhook signature.");
  }

  if (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") {
    await fulfillCheckout(event.data.object as Stripe.Checkout.Session);
  } else if (event.type === "checkout.session.async_payment_failed") {
    const session = event.data.object as Stripe.Checkout.Session;
    const orderId = session.metadata?.orderId;
    if (orderId && ObjectId.isValid(orderId)) {
      await db().collection("orders").updateOne({ _id: new ObjectId(orderId), paymentStatus: "unpaid" }, { $set: { paymentStatus: "failed", updatedAt: new Date() } });
      await db().collection("payments").updateOne({ orderId }, { $set: { status: "failed", updatedAt: new Date() } });
    }
  }
  res.json({ received: true });
}

async function fulfillCheckout(session: Stripe.Checkout.Session) {
  const orderId = session.metadata?.orderId;
  if (!orderId || !ObjectId.isValid(orderId)) throw new HttpError(400, "Checkout session is missing a valid order id.");
  const order = await db().collection("orders").findOne({ _id: new ObjectId(orderId) });
  if (!order) throw new HttpError(404, "Order for this payment was not found.");
  const expectedAmount = Math.round(Number(order.amount) * 100);
  if (session.currency !== "bdt" || session.amount_total !== expectedAmount) throw new HttpError(409, "The verified payment amount does not match the order.");
  if (session.payment_status !== "paid") return;

  const transactionId = typeof session.payment_intent === "string" ? session.payment_intent : session.id;
  const now = new Date();
  await db().collection("payments").updateOne(
    { orderId },
    { $setOnInsert: { orderId, transactionId, amount: Number(order.amount), method: "stripe", status: "paid", gatewayPaymentIntentId: typeof session.payment_intent === "string" ? session.payment_intent : null, gatewayResponse: { checkoutSessionId: session.id, paymentStatus: session.payment_status }, createdAt: now } },
    { upsert: true },
  );
  const result = await db().collection("orders").updateOne(
    { _id: new ObjectId(orderId), paymentStatus: { $ne: "paid" }, status: { $nin: ["cancelled", "refunded"] } },
    { $set: { paymentStatus: "paid", status: "confirmed", updatedAt: now } },
  );
  if (result.modifiedCount) {
    await db().collection("listings").updateOne({ _id: new ObjectId(String(order.listingId)) }, { $set: { status: "sold", updatedAt: now } });
    await db().collection("notifications").insertMany([
      { userId: String(order.buyerId), title: "Payment successful", message: `Your payment for order ${orderId} was verified.`, type: "payment", referenceId: orderId, read: false, createdAt: now },
      { userId: String(order.sellerId), title: "New paid order", message: `Order ${orderId} is ready to fulfill.`, type: "order", referenceId: orderId, read: false, createdAt: now },
    ]);
  }
}

function idOf(user: { id?: string; _id?: ObjectId }) { return user.id ?? user._id?.toString() ?? ""; }

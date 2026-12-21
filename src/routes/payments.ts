import { Router, type Request, type Response } from "express";
import Stripe from "stripe";
import { ObjectId } from "mongodb";
import { env } from "../config/env.js";
import { fulfillVerifiedPayment } from "../services/fulfillment.js";
import { db } from "../db/mongo.js";
import { authenticate } from "../middleware/auth.js";
import { asyncRoute, HttpError } from "../utils/http.js";

export const paymentsRouter = Router();
paymentsRouter.use(authenticate);

paymentsRouter.get(
  "/:orderId",
  asyncRoute(async (req, res) => {
    const rawOrderId = req.params.orderId;
    if (typeof rawOrderId !== "string" || !ObjectId.isValid(rawOrderId))
      throw new HttpError(400, "Invalid order id.");
    const orderId = rawOrderId;
    const order = await db()
      .collection("orders")
      .findOne({ _id: new ObjectId(orderId) });
    if (!order) throw new HttpError(404, "Order not found.");
    if (
      req.authUser!.role !== "admin" &&
      order.buyerId !== idOf(req.authUser!) &&
      order.sellerId !== idOf(req.authUser!)
    )
      throw new HttpError(403, "You cannot view this payment.");
    const payment = await db().collection("payments").findOne({ orderId });
    res.json({
      success: true,
      data: payment
        ? { ...payment, paymentStatus: order.paymentStatus }
        : { paymentStatus: order.paymentStatus },
    });
  }),
);

export async function stripeWebhook(req: Request, res: Response) {
  if (!env.STRIPE_SECRET_KEY || !env.STRIPE_WEBHOOK_SECRET)
    return res
      .status(503)
      .json({ success: false, message: "Stripe webhook is not configured." });
  const signature = req.header("stripe-signature");
  if (!signature || !Buffer.isBuffer(req.body))
    return res
      .status(400)
      .send("Missing Stripe signature or raw request body.");
  const stripe = new Stripe(env.STRIPE_SECRET_KEY);
  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(
      req.body,
      signature,
      env.STRIPE_WEBHOOK_SECRET,
    );
  } catch (error) {
    console.warn(
      "Stripe webhook signature rejected",
      error instanceof Error ? error.message : "unknown error",
    );
    return res.status(400).send("Invalid webhook signature.");
  }

  if (
    event.type === "checkout.session.completed" ||
    event.type === "checkout.session.async_payment_succeeded"
  ) {
    await fulfillCheckout(event.data.object as Stripe.Checkout.Session);
  } else if (
    event.type === "checkout.session.async_payment_failed" ||
    event.type === "checkout.session.expired"
  ) {
    const session = event.data.object as Stripe.Checkout.Session;
    const orderId = session.metadata?.orderId;
    if (orderId && ObjectId.isValid(orderId)) {
      const failed = await db()
        .collection("orders")
        .findOneAndUpdate(
          {
            _id: new ObjectId(orderId),
            paymentStatus: "unpaid",
            checkoutSessionId: session.id,
          },
          {
            $set: {
              status: "cancelled",
              paymentStatus: "failed",
              updatedAt: new Date(),
            },
          },
        );
      if (failed) {
        await db()
          .collection("payments")
          .updateOne(
            { orderId, status: "pending" },
            { $set: { status: "failed", updatedAt: new Date() } },
          );
        await db()
          .collection("listings")
          .updateOne(
            {
              _id: new ObjectId(String(failed.listingId)),
              reservedOrderId: orderId,
            },
            { $unset: { reservedOrderId: "", reservedUntil: "" } },
          );
      }
    }
  }
  res.json({ received: true });
}

export async function fulfillCheckout(session: Stripe.Checkout.Session) {
  if (session.payment_status !== "paid") return;
  const orderId = session.metadata?.orderId;
  if (!orderId) throw new HttpError(400, "Missing order reference.");
  await fulfillVerifiedPayment({
    orderId,
    sessionId: session.id,
    transactionId:
      typeof session.payment_intent === "string"
        ? session.payment_intent
        : session.id,
    amount: Number(session.amount_total) / 100,
    currency: session.currency ?? "",
    method: "stripe",
    paymentIntentId:
      typeof session.payment_intent === "string"
        ? session.payment_intent
        : undefined,
  });
}

function idOf(user: { id?: string; _id?: ObjectId }) {
  return user.id ?? user._id?.toString() ?? "";
}

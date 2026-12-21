import { Router, type Request, type Response } from "express";
import Stripe from "stripe";
import { ObjectId } from "mongodb";
import { env } from "../config/env.js";
import { db, mongoClient } from "../db/mongo.js";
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
  const orderId = session.metadata?.orderId;
  if (!orderId || !ObjectId.isValid(orderId))
    throw new HttpError(400, "Checkout session is missing a valid order id.");
  const order = await db()
    .collection("orders")
    .findOne({ _id: new ObjectId(orderId) });
  if (!order) throw new HttpError(404, "Order for this payment was not found.");
  const expectedAmount = Math.round(Number(order.amount) * 100);
  if (session.currency !== "bdt" || session.amount_total !== expectedAmount)
    throw new HttpError(
      409,
      "The verified payment amount does not match the order.",
    );
  if (session.payment_status !== "paid") return;

  const transactionId =
    typeof session.payment_intent === "string"
      ? session.payment_intent
      : session.id;
  const now = new Date();
  await mongoClient().withSession(async (databaseSession) => {
    await databaseSession.withTransaction(async () => {
      const options = { session: databaseSession };
      const current = await db()
        .collection("orders")
        .findOne({ _id: new ObjectId(orderId) }, options);
      if (!current) throw new HttpError(404, "Order not found.");
      if (
        current.paymentStatus === "paid" ||
        current.paymentStatus === "refunded"
      )
        return;
      if (current.checkoutSessionId && current.checkoutSessionId !== session.id)
        throw new HttpError(409, "Checkout session does not match this order.");
      const claim = await db()
        .collection("listings")
        .updateOne(
          {
            _id: new ObjectId(String(current.listingId)),
            reservedOrderId: orderId,
            status: { $in: ["approved", "active"] },
          },
          {
            $set: { status: "sold", updatedAt: now },
            $unset: { reservedOrderId: "", reservedUntil: "" },
          },
          options,
        );
      if (!claim.modifiedCount || current.status !== "pending")
        throw new HttpError(
          409,
          "Order is no longer payable. A refund review is required.",
        );
      await db()
        .collection("payments")
        .updateOne(
          { orderId },
          {
            $set: {
              transactionId,
              amount: Number(current.amount),
              method: "stripe",
              status: "paid",
              gatewayPaymentIntentId:
                typeof session.payment_intent === "string"
                  ? session.payment_intent
                  : null,
              gatewayResponse: {
                checkoutSessionId: session.id,
                paymentStatus: session.payment_status,
              },
              updatedAt: now,
            },
            $setOnInsert: { orderId, createdAt: now },
          },
          { ...options, upsert: true },
        );
      await db()
        .collection("orders")
        .updateOne(
          { _id: current._id },
          {
            $set: {
              paymentStatus: "paid",
              status: "confirmed",
              updatedAt: now,
            },
          },
          options,
        );
      await db()
        .collection("notifications")
        .insertMany(
          [
            {
              userId: String(current.buyerId),
              title: "Payment successful",
              message: `Payment for order ${orderId} was verified.`,
              type: "payment",
              referenceId: orderId,
              read: false,
              createdAt: now,
            },
            {
              userId: String(current.sellerId),
              title: "New paid order",
              message: `Order ${orderId} is ready to fulfill.`,
              type: "order",
              referenceId: orderId,
              read: false,
              createdAt: now,
            },
          ],
          options,
        );
    });
  });
}

function idOf(user: { id?: string; _id?: ObjectId }) {
  return user.id ?? user._id?.toString() ?? "";
}

import { ObjectId } from "mongodb";
import { db, mongoClient } from "../db/mongo.js";
import { HttpError } from "../utils/http.js";
import { sendUserEmail } from "./email.js";
export type VerifiedPayment = {
  orderId: string;
  sessionId: string;
  transactionId: string;
  amount: number;
  currency: string;
  method: "stripe" | "sslcommerz-sandbox";
  paymentIntentId?: string;
};
export async function fulfillVerifiedPayment(payment: VerifiedPayment) {
  if (!ObjectId.isValid(payment.orderId))
    throw new HttpError(400, "Invalid order reference.");
  const order = await db()
    .collection("orders")
    .findOne({ _id: new ObjectId(payment.orderId) });
  if (!order) throw new HttpError(404, "Order not found.");
  if (
    payment.currency.toUpperCase() !== "BDT" ||
    Math.round(payment.amount * 100) !== Math.round(Number(order.amount) * 100)
  )
    throw new HttpError(
      409,
      "The verified payment amount does not match the order.",
    );
  const now = new Date();
  let fulfilledOrder:
    | { buyerId: string; sellerId: string; amount: number }
    | undefined;
  await mongoClient().withSession(async (databaseSession) => {
    await databaseSession.withTransaction(async () => {
      const options = { session: databaseSession };
      const current = await db()
        .collection("orders")
        .findOne({ _id: new ObjectId(payment.orderId) }, options);
      if (!current) throw new HttpError(404, "Order not found.");
      if (
        current.paymentStatus === "paid" ||
        current.paymentStatus === "refunded"
      )
        return;
      if (
        current.checkoutSessionId &&
        current.checkoutSessionId !== payment.sessionId
      )
        throw new HttpError(409, "Checkout session does not match this order.");
      const claim = await db()
        .collection("listings")
        .updateOne(
          {
            _id: new ObjectId(String(current.listingId)),
            reservedOrderId: payment.orderId,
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
          { orderId: payment.orderId },
          {
            $set: {
              transactionId: payment.transactionId,
              amount: Number(current.amount),
              method: payment.method,
              status: "paid",
              gatewayPaymentIntentId: payment.paymentIntentId ?? null,
              gatewayResponse: {
                checkoutSessionId: payment.sessionId,
                paymentStatus: "paid",
              },
              updatedAt: now,
            },
            $setOnInsert: { orderId: payment.orderId, createdAt: now },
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
              message: `Payment for order ${payment.orderId} was verified.`,
              type: "payment",
              referenceId: payment.orderId,
              read: false,
              createdAt: now,
            },
            {
              userId: String(current.sellerId),
              title: "New paid order",
              message: `Order ${payment.orderId} is ready to fulfill.`,
              type: "order",
              referenceId: payment.orderId,
              read: false,
              createdAt: now,
            },
          ],
          options,
        );
      fulfilledOrder = {
        buyerId: String(current.buyerId),
        sellerId: String(current.sellerId),
        amount: Number(current.amount),
      };
    });
  });
  if (fulfilledOrder) {
    const finalized = fulfilledOrder;
    const orderId = payment.orderId;
    const amount = finalized.amount.toLocaleString();
    await Promise.all([
      sendUserEmail(finalized.buyerId, {
        subject: `Payment confirmed for Bechedaw order ${orderId}`,
        text: `Your payment of ৳${amount} for order ${orderId} was verified successfully. The seller has been notified and will prepare your order.`,
      }).catch(() => false),
      sendUserEmail(finalized.sellerId, {
        subject: `New paid Bechedaw order ${orderId}`,
        text: `Payment of ৳${amount} for order ${orderId} was verified. Please open your seller dashboard to arrange shipment.`,
      }).catch(() => false),
    ]);
  }
}

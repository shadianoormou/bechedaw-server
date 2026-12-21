import { Router } from "express";
import { ObjectId } from "mongodb";
import { timingSafeEqual } from "node:crypto";
import { env } from "../config/env.js";
import { db } from "../db/mongo.js";
import { validateSslPayment } from "../services/sslcommerz.js";
import { fulfillVerifiedPayment } from "../services/fulfillment.js";
import { asyncRoute, HttpError } from "../utils/http.js";
export const sslPaymentsRouter = Router();
sslPaymentsRouter.all(
  "/:outcome",
  asyncRoute(async (req, res) => {
    if (env.PAYMENT_PROVIDER !== "sslcommerz-sandbox")
      throw new HttpError(404, "Sandbox checkout is disabled.");
    const orderId =
      typeof req.query.order_id === "string" ? req.query.order_id : "";
    if (!ObjectId.isValid(orderId))
      throw new HttpError(400, "Invalid order reference.");
    const order = await db()
      .collection("orders")
      .findOne({
        _id: new ObjectId(orderId),
        paymentMethod: "sslcommerz-sandbox",
      });
    if (!order) throw new HttpError(404, "Sandbox order not found.");
    const expected = Buffer.from(String(order.callbackToken ?? ""));
    const supplied = Buffer.from(String(req.query.state ?? ""));
    if (
      !expected.length ||
      expected.length !== supplied.length ||
      !timingSafeEqual(expected, supplied)
    )
      throw new HttpError(403, "Callback authorization failed.");
    const outcome = String(req.params.outcome);
    if (!["success", "fail", "cancel", "ipn"].includes(outcome))
      throw new HttpError(404, "Callback not found.");
    if (outcome === "success" || outcome === "ipn") {
      const valId = String(req.body?.val_id ?? req.query.val_id ?? "");
      if (!valId)
        throw new HttpError(400, "Missing gateway validation reference.");
      const payment = await validateSslPayment(valId);
      if (payment.tran_id !== orderId)
        throw new HttpError(409, "The transaction does not match this order.");
      if (!payment.bank_tran_id)
        throw new HttpError(
          409,
          "Missing verified bank transaction reference.",
        );
      await fulfillVerifiedPayment({
        orderId,
        sessionId: String(order.checkoutSessionId),
        transactionId: String(payment.bank_tran_id ?? payment.val_id),
        amount: Number(payment.amount),
        currency: String(payment.currency),
        method: "sslcommerz-sandbox",
      });
      if (outcome === "ipn") return res.json({ received: true });
      return res.redirect(
        303,
        `${env.FRONTEND_ORIGIN}/payment/success?order_id=${orderId}&session_id=${encodeURIComponent(String(order.checkoutSessionId))}`,
      );
    }
    const updated = await db()
      .collection("orders")
      .updateOne(
        { _id: order._id, status: "pending", paymentStatus: "unpaid" },
        {
          $set: {
            status: "cancelled",
            paymentStatus: outcome === "fail" ? "failed" : "unpaid",
            updatedAt: new Date(),
          },
        },
      );
    if (updated.modifiedCount) {
      await db()
        .collection("listings")
        .updateOne(
          {
            _id: new ObjectId(String(order.listingId)),
            reservedOrderId: orderId,
          },
          { $unset: { reservedOrderId: "", reservedUntil: "" } },
        );
      await db()
        .collection("payments")
        .updateOne(
          { orderId, status: "pending" },
          { $set: { status: "failed" } },
        );
    }
    return res.redirect(
      303,
      `${env.FRONTEND_ORIGIN}/payment/cancel?order_id=${orderId}`,
    );
  }),
);

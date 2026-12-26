import { refundSslPayment, getSslRefund } from "../services/sslcommerz.js";
import { Router } from "express";
import { z } from "zod";
import { ObjectId, type Document, type Filter } from "mongodb";
import { stripeGateway } from "../services/stripe.js";
import { env } from "../config/env.js";
import { db } from "../db/mongo.js";
import { authenticate, allowRoles } from "../middleware/auth.js";
import { sendUserEmail } from "../services/email.js";
import { asyncRoute, HttpError, parseBody } from "../utils/http.js";

export const adminRouter = Router();
adminRouter.use(authenticate, allowRoles("admin"));
adminRouter.get(
  "/assistant-status",
  asyncRoute(async (_req, res) => {
    const status = await db()
      .collection<{ _id: string }>("platformSettings")
      .findOne({ _id: "assistant-status" });
    res.json({
      success: true,
      data: status ?? { providerStatus: "not-checked" },
    });
  }),
);

adminRouter.get(
  "/users",
  asyncRoute(async (req, res) => {
    const search =
      typeof req.query.q === "string" ? req.query.q.trim().slice(0, 100) : "";
    const filter = search
      ? { $or: [{ name: rx(search) }, { email: rx(search) }] }
      : {};
    const users = await db()
      .collection("users")
      .find(filter, { projection: { password: 0, passwordHash: 0 } })
      .sort({ createdAt: -1 })
      .limit(200)
      .toArray();
    res.json({ success: true, data: users.map(safeUser) });
  }),
);

adminRouter.patch(
  "/users/:id/ban",
  asyncRoute(async (req, res) => {
    const id = userParam(req.params.id);
    const body = parseBody(z.object({ isBanned: z.boolean() }), req.body);
    if (id === userId(req.authUser!))
      throw new HttpError(400, "You cannot suspend your own admin account.");
    const result = await db()
      .collection("users")
      .updateOne(userFilterByText(id), {
        $set: { isBanned: body.isBanned, updatedAt: new Date() },
      });
    if (!result.matchedCount) throw new HttpError(404, "User not found.");
    await db()
      .collection("listings")
      .updateMany(
        { sellerId: id },
        { $set: { sellerSuspended: body.isBanned } },
      );
    res.json({
      success: true,
      message: body.isBanned ? "Account suspended." : "Account restored.",
    });
  }),
);

adminRouter.patch(
  "/users/:id/promote",
  asyncRoute(async (req, res) => {
    const id = userParam(req.params.id);
    const body = parseBody(
      z.object({ businessName: z.string().trim().min(2).max(100) }),
      req.body,
    );
    const user = await db().collection("users").findOne(userFilterByText(id));
    if (!user) throw new HttpError(404, "User not found.");
    await db()
      .collection("users")
      .updateOne(userFilterByText(id), {
        $set: {
          role: "seller",
          sellerStatus: "approved",
          businessName: body.businessName,
          updatedAt: new Date(),
        },
      });
    res.json({ success: true, message: "User promoted to approved seller." });
  }),
);

adminRouter.get(
  "/sellers",
  asyncRoute(async (req, res) => {
    const status = typeof req.query.status === "string" ? req.query.status : "";
    const filter: Record<string, unknown> = { role: "seller" };
    if (["pending", "approved", "rejected"].includes(status))
      filter.sellerStatus = status;
    const sellers = await db()
      .collection("users")
      .find(filter, { projection: { password: 0, passwordHash: 0 } })
      .sort({ updatedAt: -1 })
      .limit(200)
      .toArray();
    res.json({ success: true, data: sellers.map(safeUser) });
  }),
);

adminRouter.get(
  "/seller-applications",
  asyncRoute(async (req, res) => {
    const status =
      typeof req.query.status === "string" ? req.query.status : "pending";
    const filter = ["pending", "approved", "rejected"].includes(status)
      ? { status }
      : {};
    const rows = await db()
      .collection("sellerApplications")
      .find(filter)
      .sort({ createdAt: -1 })
      .limit(200)
      .toArray();
    const userIds = rows.map((row) => row.userId);
    const users = userIds.length
      ? await db()
          .collection("users")
          .find({
            $or: userIds.flatMap((id) => userFilterByText(id).$or ?? []),
          })
          .toArray()
      : [];
    const userById = new Map(
      users.map((user) => [String(user.id ?? user._id), user]),
    );
    res.json({
      success: true,
      data: rows.map((row) => ({
        ...row,
        applicant: safeUser(userById.get(row.userId) ?? {}),
      })),
    });
  }),
);

adminRouter.patch(
  "/seller-applications/:id",
  asyncRoute(async (req, res) => {
    const id = parseId(req.params.id);
    const body = parseBody(
      z.object({ decision: z.enum(["approved", "rejected"]) }),
      req.body,
    );
    const application = await db()
      .collection("sellerApplications")
      .findOne({ _id: id, status: "pending" });
    if (!application)
      throw new HttpError(404, "Pending application not found.");
    const now = new Date();
    await db()
      .collection("sellerApplications")
      .updateOne(
        { _id: id },
        {
          $set: {
            status: body.decision,
            reviewedBy: userId(req.authUser!),
            reviewedAt: now,
          },
        },
      );
    const update =
      body.decision === "approved"
        ? {
            role: "seller",
            sellerStatus: "approved",
            businessName: application.businessName,
            businessDescription: application.businessDescription,
          }
        : { role: "user", sellerStatus: "rejected" };
    await db()
      .collection("users")
      .updateOne(userFilterByText(application.userId), {
        $set: { ...update, updatedAt: now },
      });
    await notify(
      application.userId,
      body.decision === "approved"
        ? "Seller application approved"
        : "Seller application rejected",
      body.decision === "approved"
        ? "Your seller account is ready."
        : "Your application was not approved. You can update it and apply again.",
      "seller-application",
      id.toString(),
    );
    await sendUserEmail(application.userId, {
      subject:
        body.decision === "approved"
          ? "Your Bechedaw seller application was approved"
          : "Your Bechedaw seller application was not approved",
      text:
        body.decision === "approved"
          ? `Congratulations! Your seller application for ${application.businessName} was approved. You can now publish listings and manage orders on Bechedaw.`
          : `Your seller application for ${application.businessName} was not approved this time. You can update your information and apply again from your Bechedaw dashboard.`,
    }).catch(() => false);
    res.json({
      success: true,
      message: `Seller application ${body.decision}.`,
    });
  }),
);

adminRouter.get(
  "/listings",
  asyncRoute(async (req, res) => {
    const status = typeof req.query.status === "string" ? req.query.status : "";
    const q =
      typeof req.query.q === "string" ? req.query.q.trim().slice(0, 100) : "";
    const filter: Record<string, unknown> = { deletedAt: { $exists: false } };
    if (["pending", "approved", "active", "rejected", "sold"].includes(status))
      filter.status = status;
    if (q) filter.$or = [{ title: rx(q) }, { location: rx(q) }];
    const sort: Record<string, 1 | -1> =
      req.query.sort === "price-asc"
        ? { price: 1 }
        : req.query.sort === "price-desc"
          ? { price: -1 }
          : { createdAt: -1 };
    const listings = await db()
      .collection("listings")
      .find(filter)
      .sort(sort)
      .limit(200)
      .toArray();
    res.json({ success: true, data: listings });
  }),
);

adminRouter.patch(
  "/listings/:id",
  asyncRoute(async (req, res) => {
    const id = parseId(req.params.id);
    const body = parseBody(
      z
        .object({
          status: z.enum(["approved", "rejected", "active", "sold"]).optional(),
          isFeatured: z.boolean().optional(),
        })
        .refine((value) => Object.keys(value).length > 0),
      req.body,
    );
    const listing = await db().collection("listings").findOne({ _id: id });
    if (!listing) throw new HttpError(404, "Listing not found.");
    await db()
      .collection("listings")
      .updateOne({ _id: id }, { $set: { ...body, updatedAt: new Date() } });
    if (body.status === "approved" || body.status === "rejected") {
      await notify(
        String(listing.sellerId),
        `Listing ${body.status}`,
        `${listing.title} was ${body.status} by the admin team.`,
        "listing",
        id.toString(),
      );
      await sendUserEmail(String(listing.sellerId), {
        subject: `Your Bechedaw listing was ${body.status}`,
        text: `${listing.title} was ${body.status} by the Bechedaw admin team.${body.status === "approved" ? " It is now eligible to appear in the marketplace." : " Please review the listing and submit an updated version if needed."}`,
      }).catch(() => false);
    }
    res.json({ success: true, message: "Listing updated." });
  }),
);

adminRouter.get(
  "/categories",
  asyncRoute(async (_req, res) => {
    const categories = await db()
      .collection("categories")
      .find({})
      .sort({ name: 1 })
      .toArray();
    res.json({ success: true, data: categories });
  }),
);

adminRouter.post(
  "/categories",
  asyncRoute(async (req, res) => {
    const body = parseBody(categorySchema, req.body);
    const category = { ...body, isActive: true, createdAt: new Date() };
    const result = await db().collection("categories").insertOne(category);
    res.status(201).json({
      success: true,
      data: { id: result.insertedId.toString(), ...category },
    });
  }),
);

adminRouter.patch(
  "/categories/:id",
  asyncRoute(async (req, res) => {
    const id = parseId(req.params.id);
    const body = parseBody(
      categorySchema.partial().extend({ isActive: z.boolean().optional() }),
      req.body,
    );
    const result = await db()
      .collection("categories")
      .updateOne({ _id: id }, { $set: body });
    if (!result.matchedCount) throw new HttpError(404, "Category not found.");
    res.json({ success: true, message: "Category updated." });
  }),
);

adminRouter.delete(
  "/categories/:id",
  asyncRoute(async (req, res) => {
    const id = parseId(req.params.id);
    const hasListings = await db()
      .collection("listings")
      .findOne({ categoryId: id.toString() });
    if (hasListings)
      throw new HttpError(
        409,
        "This category still has listings. Deactivate it instead.",
      );
    const result = await db().collection("categories").deleteOne({ _id: id });
    if (!result.deletedCount) throw new HttpError(404, "Category not found.");
    res.json({ success: true, message: "Category deleted." });
  }),
);

adminRouter.get(
  "/orders",
  asyncRoute(async (req, res) => {
    const filter: Record<string, unknown> = {};
    if (typeof req.query.status === "string" && req.query.status)
      filter.status = req.query.status;
    if (typeof req.query.paymentStatus === "string" && req.query.paymentStatus)
      filter.paymentStatus = req.query.paymentStatus;
    if (typeof req.query.q === "string" && req.query.q.trim()) {
      const q = req.query.q.trim();
      const people = await db()
        .collection("users")
        .find({ $or: [{ name: rx(q) }, { email: rx(q) }] })
        .toArray();
      const ids = people.map((person) => String(person.id ?? person._id));
      filter.$or = [
        { buyerId: { $in: ids } },
        { sellerId: { $in: ids } },
        ...(ObjectId.isValid(q) ? [{ _id: new ObjectId(q) }] : []),
      ];
    }
    if (
      typeof req.query.from === "string" &&
      !Number.isNaN(Date.parse(req.query.from))
    )
      filter.createdAt = { $gte: new Date(req.query.from) };
    const rows = await db()
      .collection("orders")
      .find(filter)
      .sort({ createdAt: -1 })
      .limit(300)
      .toArray();
    res.json({ success: true, data: rows });
  }),
);

adminRouter.get(
  "/transactions",
  asyncRoute(async (_req, res) => {
    const rows = await db()
      .collection("payments")
      .find({})
      .sort({ createdAt: -1 })
      .limit(300)
      .toArray();
    res.json({ success: true, data: rows });
  }),
);

adminRouter.post(
  "/orders/:id/refund",
  asyncRoute(async (req, res) => {
    const id = parseId(req.params.id);
    const order = await db()
      .collection("orders")
      .findOne({ _id: id, paymentStatus: "paid" });
    if (!order) throw new HttpError(404, "Paid order not found.");
    const payment = await db()
      .collection("payments")
      .findOne({ orderId: id.toString(), status: "paid" });
    if (payment?.method === "sslcommerz-sandbox") {
      const reference = payment.refundGatewayResponse?.refund_ref_id;
      const refund = reference
        ? await getSslRefund(String(reference))
        : await refundSslPayment(
            String(payment.transactionId),
            Number(order.amount),
            `r-${id}`,
          );
      await db()
        .collection("payments")
        .updateOne(
          { _id: payment._id },
          {
            $set: {
              refundRequested: true,
              refundGatewayResponse: refund,
              updatedAt: new Date(),
            },
          },
        );
      if (refund.status?.toLowerCase() === "refunded") {
        await db()
          .collection("payments")
          .updateOne(
            { _id: payment._id },
            { $set: { status: "refunded", updatedAt: new Date() } },
          );
        await db()
          .collection("orders")
          .updateOne(
            { _id: id },
            {
              $set: {
                status: "refunded",
                paymentStatus: "refunded",
                updatedAt: new Date(),
              },
            },
          );
        await emailOrderParties(
          order,
          "Payment refunded",
          `Order ${id} was refunded. The payment reversal was confirmed by the sandbox gateway.`,
        );
        return res.json({
          success: true,
          message: "Sandbox refund confirmed by the gateway.",
        });
      }
      return res.json({
        success: true,
        message: "Sandbox refund request submitted for gateway processing.",
      });
    }
    if (!payment?.gatewayPaymentIntentId)
      throw new HttpError(
        409,
        "This payment does not have a refundable Stripe intent.",
      );
    if (!env.STRIPE_SECRET_KEY)
      throw new HttpError(
        503,
        "Refunds are unavailable until Stripe is configured.",
      );
    const stripe = stripeGateway();
    await stripe.refunds.create(
      { payment_intent: String(payment.gatewayPaymentIntentId) },
      { idempotencyKey: `refund-${id}` },
    );
    await db()
      .collection("payments")
      .updateOne(
        { _id: payment._id },
        { $set: { status: "refunded", updatedAt: new Date() } },
      );
    await db()
      .collection("orders")
      .updateOne(
        { _id: id },
        {
          $set: {
            status: "refunded",
            paymentStatus: "refunded",
            updatedAt: new Date(),
          },
        },
      );
    await emailOrderParties(
      order,
      "Payment refunded",
      `Order ${id} was refunded. The payment reversal has been submitted successfully.`,
    );
    res.json({ success: true, message: "Refund submitted." });
  }),
);

adminRouter.get(
  "/reviews",
  asyncRoute(async (_req, res) => {
    const rows = await db()
      .collection("reviews")
      .find({})
      .sort({ createdAt: -1 })
      .limit(300)
      .toArray();
    res.json({ success: true, data: rows });
  }),
);

adminRouter.delete(
  "/reviews/:id",
  asyncRoute(async (req, res) => {
    const id = parseId(req.params.id);
    const result = await db().collection("reviews").deleteOne({ _id: id });
    if (!result.deletedCount) throw new HttpError(404, "Review not found.");
    res.json({ success: true, message: "Review removed." });
  }),
);

adminRouter.delete(
  "/listings/:id",
  asyncRoute(async (req, res) => {
    const id = parseId(req.params.id);
    const result = await db()
      .collection("listings")
      .updateOne(
        { _id: id, reservedOrderId: { $exists: false } },
        { $set: { deletedAt: new Date() } },
      );
    if (!result.matchedCount)
      throw new HttpError(
        409,
        "Listing is unavailable or has an active checkout.",
      );
    res.json({ success: true, message: "Listing removed." });
  }),
);
adminRouter.get(
  "/users/:id",
  asyncRoute(async (req, res) => {
    const id = userParam(req.params.id);
    const person = await db().collection("users").findOne(userFilterByText(id));
    if (!person) throw new HttpError(404, "User not found.");
    const [orders, listings] = await Promise.all([
      db()
        .collection("orders")
        .find({ $or: [{ buyerId: id }, { sellerId: id }] })
        .limit(100)
        .toArray(),
      db().collection("listings").find({ sellerId: id }).limit(100).toArray(),
    ]);
    res.json({
      success: true,
      data: { user: safeUser(person), orders, listings },
    });
  }),
);

const categorySchema = z.object({
  name: z.string().trim().min(2).max(60),
  description: z.string().trim().max(400),
  image: z.string().url().or(z.literal("")),
});
function parseId(value: string | string[] | undefined) {
  if (typeof value !== "string" || !ObjectId.isValid(value))
    throw new HttpError(400, "Invalid id.");
  return new ObjectId(value);
}
function userId(user: { id?: string; _id?: ObjectId }) {
  return user.id ?? user._id?.toString() ?? "";
}
function userParam(value: string | string[] | undefined) {
  if (typeof value !== "string" || !value)
    throw new HttpError(400, "Invalid user id.");
  return value;
}
function userFilterByText(id: string): Filter<Document> {
  const matches: Filter<Document>[] = [{ id }];
  if (ObjectId.isValid(id)) matches.push({ _id: new ObjectId(id) });
  return { $or: matches };
}
function safeUser(user: Record<string, unknown>) {
  return {
    id: String(user.id ?? user._id ?? ""),
    name: user.name,
    email: user.email,
    image: user.image ?? null,
    role: user.role ?? "user",
    sellerStatus: user.sellerStatus ?? "none",
    businessName: user.businessName ?? "",
    isBanned: user.isBanned ?? false,
  };
}
function rx(value: string) {
  return {
    $regex: value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
    $options: "i",
  };
}
async function notify(
  userId: string,
  title: string,
  message: string,
  type: string,
  referenceId: string,
) {
  await db().collection("notifications").insertOne({
    userId,
    title,
    message,
    type,
    referenceId,
    read: false,
    createdAt: new Date(),
  });
}

async function emailOrderParties(
  order: Record<string, unknown>,
  subject: string,
  text: string,
) {
  const recipients = [String(order.buyerId ?? ""), String(order.sellerId ?? "")]
    .filter(Boolean);
  await Promise.all(
    [...new Set(recipients)].map((userId) =>
      sendUserEmail(userId, { subject, text }).catch(() => false),
    ),
  );
}

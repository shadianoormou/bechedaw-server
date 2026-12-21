import { Router } from "express";
import { z } from "zod";
import { ObjectId } from "mongodb";
import { db } from "../db/mongo.js";
import { authenticate, allowRoles } from "../middleware/auth.js";
import type { AppUser } from "../types/index.js";
import { asyncRoute, HttpError, parseBody } from "../utils/http.js";

export const accountRouter = Router();
accountRouter.use(authenticate);

accountRouter.get(
  "/me",
  asyncRoute(async (req, res) => {
    res.json({ success: true, data: safeUser(req.authUser!) });
  }),
);

accountRouter.patch(
  "/me",
  asyncRoute(async (req, res) => {
    const body = parseBody(
      z
        .object({
          name: z.string().trim().min(2).max(80).optional(),
          image: z.string().url().or(z.literal("")).optional(),
          phone: z.string().trim().max(30).optional(),
          address: z.string().trim().max(300).optional(),
          businessName: z.string().trim().min(2).max(100).optional(),
          businessDescription: z.string().trim().max(1000).optional(),
        })
        .refine(
          (value) => Object.keys(value).length > 0,
          "At least one field is required.",
        ),
      req.body,
    );
    await db()
      .collection("users")
      .updateOne(userFilter(req.authUser!), {
        $set: { ...body, updatedAt: new Date() },
      });
    const fresh = await db()
      .collection<AppUser>("users")
      .findOne(userFilter(req.authUser!));
    res.json({
      success: true,
      data: safeUser(fresh ?? req.authUser!),
      message: "Profile updated.",
    });
  }),
);

accountRouter.get(
  "/overview",
  asyncRoute(async (req, res) => {
    const user = req.authUser!;
    if (user.role === "admin") {
      const [
        users,
        sellers,
        listings,
        orders,
        revenue,
        pendingApplications,
        monthlyOrders,
        popularCategories,
      ] = await Promise.all([
        db()
          .collection("users")
          .countDocuments({ role: "user", isBanned: { $ne: true } }),
        db().collection("users").countDocuments({ role: "seller" }),
        db()
          .collection("listings")
          .countDocuments({ deletedAt: { $exists: false } }),
        db().collection("orders").countDocuments(),
        sumField("payments", { status: "paid" }, "amount"),
        db()
          .collection("sellerApplications")
          .countDocuments({ status: "pending" }),
        db()
          .collection("orders")
          .aggregate([
            { $match: { createdAt: { $gte: monthsAgo(6) } } },
            {
              $group: {
                _id: { $dateToString: { format: "%Y-%m", date: "$createdAt" } },
                orders: { $sum: 1 },
                revenue: {
                  $sum: {
                    $cond: [{ $eq: ["$paymentStatus", "paid"] }, "$amount", 0],
                  },
                },
              },
            },
            { $sort: { _id: 1 } },
          ])
          .toArray(),
        db()
          .collection("listings")
          .aggregate([
            {
              $match: {
                status: { $in: ["active", "approved"] },
                deletedAt: { $exists: false },
              },
            },
            { $group: { _id: "$categoryId", listings: { $sum: 1 } } },
            { $sort: { listings: -1 } },
            { $limit: 5 },
            {
              $lookup: {
                from: "categories",
                let: { categoryId: "$_id" },
                pipeline: [
                  {
                    $match: {
                      $expr: { $eq: [{ $toString: "$_id" }, "$$categoryId"] },
                    },
                  },
                ],
                as: "category",
              },
            },
          ])
          .toArray(),
      ]);
      return res.json({
        success: true,
        data: {
          role: "admin",
          users,
          sellers,
          listings,
          orders,
          revenue,
          pendingApplications,
          monthlyOrders,
          popularCategories,
        },
      });
    }

    if (user.role === "seller" && user.sellerStatus === "approved") {
      const id = idOf(user);
      const [listingCounts, orders, revenue, pendingShipments, recentOrders] =
        await Promise.all([
          db()
            .collection("listings")
            .aggregate([
              { $match: { sellerId: id, deletedAt: { $exists: false } } },
              { $group: { _id: "$status", count: { $sum: 1 } } },
            ])
            .toArray(),
          db().collection("orders").countDocuments({ sellerId: id }),
          sumField("orders", { sellerId: id, paymentStatus: "paid" }, "amount"),
          db()
            .collection("orders")
            .countDocuments({ sellerId: id, status: "confirmed" }),
          db()
            .collection("orders")
            .find({ sellerId: id })
            .sort({ createdAt: -1 })
            .limit(5)
            .toArray(),
        ]);
      return res.json({
        success: true,
        data: {
          role: "seller",
          listings: listingCounts.reduce(
            (sum, row) => sum + Number(row.count),
            0,
          ),
          listingCounts,
          orders,
          revenue,
          pendingShipments,
          recentOrders,
        },
      });
    }

    const id = idOf(user);
    const [orders, spent, wishlistCount, recentOrders, recentReviews] =
      await Promise.all([
        db().collection("orders").countDocuments({ buyerId: id }),
        sumField("orders", { buyerId: id, paymentStatus: "paid" }, "amount"),
        db()
          .collection("users")
          .findOne(userFilter(user), { projection: { wishlist: 1 } })
          .then((item) =>
            Array.isArray(item?.wishlist) ? item.wishlist.length : 0,
          ),
        db()
          .collection("orders")
          .find({ buyerId: id })
          .sort({ createdAt: -1 })
          .limit(5)
          .toArray(),
        db()
          .collection("reviews")
          .find({ reviewerId: id })
          .sort({ createdAt: -1 })
          .limit(5)
          .toArray(),
      ]);
    res.json({
      success: true,
      data: {
        role: "user",
        orders,
        spent,
        wishlistCount,
        recentOrders,
        recentReviews,
        sellerStatus: user.sellerStatus,
      },
    });
  }),
);

accountRouter.get(
  "/payments",
  asyncRoute(async (req, res) => {
    const id = idOf(req.authUser!);
    const orders = await db()
      .collection("orders")
      .find({ $or: [{ buyerId: id }, { sellerId: id }] })
      .toArray();
    const payments = await db()
      .collection("payments")
      .find({ orderId: { $in: orders.map((order) => String(order._id)) } })
      .sort({ createdAt: -1 })
      .toArray();
    res.json({ success: true, data: payments });
  }),
);

accountRouter.get(
  "/reviews",
  asyncRoute(async (req, res) => {
    const rows = await db()
      .collection("reviews")
      .find({ reviewerId: idOf(req.authUser!) })
      .sort({ createdAt: -1 })
      .toArray();
    res.json({ success: true, data: rows });
  }),
);

accountRouter.get(
  "/wishlist",
  asyncRoute(async (req, res) => {
    const profile = await db()
      .collection("users")
      .findOne(userFilter(req.authUser!), { projection: { wishlist: 1 } });
    const ids: string[] = Array.isArray(profile?.wishlist)
      ? profile.wishlist
      : [];
    const objectIds = ids
      .filter(ObjectId.isValid)
      .map((id) => new ObjectId(id));
    const listings = objectIds.length
      ? await db()
          .collection("listings")
          .find({
            _id: { $in: objectIds },
            status: { $in: ["approved", "active"] },
            deletedAt: { $exists: false },
          })
          .toArray()
      : [];
    res.json({ success: true, data: listings });
  }),
);

accountRouter.post(
  "/wishlist/:listingId",
  asyncRoute(async (req, res) => {
    const listingId = parseId(req.params.listingId);
    const found = await db()
      .collection("listings")
      .findOne({
        _id: listingId,
        status: { $in: ["approved", "active"] },
        deletedAt: { $exists: false },
      });
    if (!found) throw new HttpError(404, "Listing not found.");
    await db()
      .collection("users")
      .updateOne(userFilter(req.authUser!), {
        $addToSet: { wishlist: listingId.toString() },
      });
    res.json({ success: true, message: "Saved to your wishlist." });
  }),
);

accountRouter.delete(
  "/wishlist/:listingId",
  asyncRoute(async (req, res) => {
    const listingId = parseId(req.params.listingId).toString();
    await db()
      .collection<{ wishlist?: string[] }>("users")
      .updateOne(userFilter(req.authUser!), { $pull: { wishlist: listingId } });
    res.json({ success: true, message: "Removed from your wishlist." });
  }),
);

accountRouter.get(
  "/notifications",
  asyncRoute(async (req, res) => {
    const items = await db()
      .collection("notifications")
      .find({ userId: idOf(req.authUser!) })
      .sort({ createdAt: -1 })
      .limit(30)
      .toArray();
    res.json({ success: true, data: items });
  }),
);

accountRouter.patch(
  "/notifications/:id/read",
  asyncRoute(async (req, res) => {
    const id = parseId(req.params.id);
    await db()
      .collection("notifications")
      .updateOne(
        { _id: id, userId: idOf(req.authUser!) },
        { $set: { read: true } },
      );
    res.json({ success: true });
  }),
);

accountRouter.get(
  "/seller-application",
  asyncRoute(async (req, res) => {
    const application = await db()
      .collection("sellerApplications")
      .findOne({ userId: idOf(req.authUser!) }, { sort: { createdAt: -1 } });
    res.json({ success: true, data: application });
  }),
);

accountRouter.post(
  "/seller-application",
  asyncRoute(async (req, res) => {
    const body = parseBody(
      z.object({
        businessName: z.string().trim().min(2).max(100),
        businessDescription: z.string().trim().min(20).max(1000),
        documentUrl: z
          .string()
          .max(750000)
          .refine(
            (value) =>
              !value ||
              /^https:\/\//.test(value) ||
              /^data:(image\/(jpeg|png|webp)|application\/pdf);base64,/.test(
                value,
              ),
            "Upload an image or PDF document.",
          )
          .optional(),
      }),
      req.body,
    );
    const current = req.authUser!;
    if (current.role === "admin")
      throw new HttpError(
        403,
        "Administrators cannot apply for seller access.",
      );
    if (current.role === "seller" && current.sellerStatus === "approved")
      throw new HttpError(409, "Your seller account is already approved.");
    const pending = await db()
      .collection("sellerApplications")
      .findOne({ userId: idOf(current), status: "pending" });
    if (pending)
      throw new HttpError(
        409,
        "You already have a pending seller application.",
      );
    const now = new Date();
    await db()
      .collection("sellerApplications")
      .insertOne({
        userId: idOf(current),
        businessName: body.businessName,
        businessDescription: body.businessDescription,
        documentUrl: body.documentUrl || null,
        status: "pending",
        reviewedBy: null,
        reviewedAt: null,
        createdAt: now,
      });
    await db()
      .collection("users")
      .updateOne(userFilter(current), {
        $set: {
          role: "seller",
          sellerStatus: "pending",
          businessName: body.businessName,
          businessDescription: body.businessDescription,
          updatedAt: now,
        },
      });
    const admins = await db()
      .collection("users")
      .find({ role: "admin" }, { projection: { id: 1, _id: 1 } })
      .toArray();
    if (admins.length)
      await db()
        .collection("notifications")
        .insertMany(
          admins.map((admin) => ({
            userId: String(admin.id ?? admin._id),
            title: "Seller application received",
            message: `${body.businessName} requested seller access.`,
            type: "seller-application",
            read: false,
            createdAt: now,
          })),
        );
    res.status(201).json({
      success: true,
      message: "Application submitted for admin review.",
    });
  }),
);

function safeUser(user: AppUser) {
  return {
    id: idOf(user),
    name: user.name,
    email: user.email,
    image: user.image ?? null,
    role: user.role,
    sellerStatus: user.sellerStatus,
    businessName: user.businessName ?? "",
    businessDescription: user.businessDescription ?? "",
    phone: user.phone ?? "",
    address: user.address ?? "",
  };
}
function idOf(user: AppUser) {
  return user.id ?? user._id?.toString() ?? "";
}
function userFilter(user: AppUser) {
  const id = idOf(user);
  const conditions: Record<string, unknown>[] = [{ id }];
  if (ObjectId.isValid(id)) conditions.push({ _id: new ObjectId(id) });
  return { $or: conditions };
}
function parseId(value: string | string[] | undefined) {
  if (typeof value !== "string" || !ObjectId.isValid(value))
    throw new HttpError(400, "Invalid id.");
  return new ObjectId(value);
}
function monthsAgo(months: number) {
  const date = new Date();
  date.setMonth(date.getMonth() - months);
  return date;
}
async function sumField(
  collection: string,
  filter: Record<string, unknown>,
  field: string,
) {
  const [result] = await db()
    .collection(collection)
    .aggregate([
      { $match: filter },
      { $group: { _id: null, total: { $sum: `$${field}` } } },
    ])
    .toArray();
  return result?.total ?? 0;
}

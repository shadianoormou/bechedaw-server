import { Router } from "express";
import { z } from "zod";
import { ObjectId } from "mongodb";
import { db } from "../db/mongo.js";
import { authenticate, allowRoles } from "../middleware/auth.js";
import { sendUserEmail } from "../services/email.js";
import type { ListingRecord } from "../types/index.js";
import { asyncRoute, HttpError, parseBody, routeParam } from "../utils/http.js";

export const catalogRouter = Router();

catalogRouter.get(
  "/listings/mine",
  authenticate,
  allowRoles("seller"),
  asyncRoute(async (req, res) => {
    const listings = await db()
      .collection<ListingRecord>("listings")
      .find({ sellerId: userId(req), deletedAt: { $exists: false } })
      .sort({ createdAt: -1 })
      .limit(100)
      .toArray();
    res.json({ success: true, data: listings });
  }),
);

catalogRouter.get(
  "/listings/mine/:id",
  authenticate,
  allowRoles("seller"),
  asyncRoute(async (req, res) => {
    const listing = await db()
      .collection("listings")
      .findOne({
        _id: parseId(routeParam(req, "id"), "listing"),
        sellerId: userId(req),
        deletedAt: { $exists: false },
      });
    if (!listing) throw new HttpError(404, "Listing not found.");
    res.json({ success: true, data: listing });
  }),
);

catalogRouter.get(
  "/categories",
  asyncRoute(async (_req, res) => {
    const categories = await db()
      .collection("categories")
      .find({ isActive: { $ne: false } })
      .sort({ name: 1 })
      .toArray();
    res.json({ success: true, data: categories });
  }),
);

catalogRouter.get(
  "/listings",
  asyncRoute(async (req, res) => {
    const query = z
      .object({
        q: z.string().trim().max(120).optional(),
        category: z.string().trim().max(100).optional(),
        minPrice: z.coerce.number().nonnegative().optional(),
        maxPrice: z.coerce.number().nonnegative().optional(),
        condition: z
          .enum(["new", "like-new", "used", "refurbished"])
          .optional(),
        location: z.string().trim().max(100).optional(),
        sort: z
          .enum(["newest", "price-asc", "price-desc", "popular"])
          .default("newest"),
        page: z.coerce.number().int().positive().default(1),
        limit: z.coerce.number().int().min(1).max(48).default(12),
      })
      .parse(req.query);
    if (
      query.minPrice !== undefined &&
      query.maxPrice !== undefined &&
      query.minPrice > query.maxPrice
    ) {
      throw new HttpError(
        400,
        "Minimum price cannot be greater than maximum price.",
      );
    }

    const filter: Record<string, unknown> = {
      status: { $in: ["approved", "active"] },
      deletedAt: { $exists: false },
      sellerSuspended: { $ne: true },
    };
    if (query.category) filter.categoryId = query.category;
    if (query.condition) filter.condition = query.condition;
    if (query.location)
      filter.location = { $regex: escapeRegex(query.location), $options: "i" };
    if (query.minPrice !== undefined || query.maxPrice !== undefined) {
      filter.price = {
        ...(query.minPrice === undefined ? {} : { $gte: query.minPrice }),
        ...(query.maxPrice === undefined ? {} : { $lte: query.maxPrice }),
      };
    }
    if (query.q) {
      const search = { $regex: escapeRegex(query.q), $options: "i" };
      filter.$or = [
        { title: search },
        { description: search },
        { location: search },
      ];
    }

    const sort: Record<string, 1 | -1> =
      query.sort === "price-asc"
        ? { price: 1 }
        : query.sort === "price-desc"
          ? { price: -1 }
          : query.sort === "popular"
            ? { views: -1, createdAt: -1 }
            : { createdAt: -1 };
    const collection = db().collection<ListingRecord>("listings");
    const [items, total] = await Promise.all([
      collection
        .find(filter)
        .sort(sort)
        .skip((query.page - 1) * query.limit)
        .limit(query.limit)
        .toArray(),
      collection.countDocuments(filter),
    ]);
    res.json({
      success: true,
      data: items,
      pagination: {
        page: query.page,
        limit: query.limit,
        total,
        pages: Math.max(1, Math.ceil(total / query.limit)),
      },
    });
  }),
);

catalogRouter.get(
  "/listings/featured",
  asyncRoute(async (_req, res) => {
    const items = await db()
      .collection<ListingRecord>("listings")
      .find({
        status: { $in: ["approved", "active"] },
        isFeatured: true,
        sellerSuspended: { $ne: true },
        deletedAt: { $exists: false },
      })
      .sort({ createdAt: -1 })
      .limit(8)
      .toArray();
    res.json({ success: true, data: items });
  }),
);

catalogRouter.get(
  "/testimonials",
  asyncRoute(async (_req, res) => {
    const testimonials = await db()
      .collection("reviews")
      .aggregate([
        { $sort: { createdAt: -1 } },
        { $limit: 8 },
        {
          $lookup: {
            from: "users",
            let: { reviewerId: "$reviewerId" },
            pipeline: [
              { $match: { $expr: { $eq: [{ $toString: "$_id" }, "$$reviewerId"] } } },
              { $project: { name: 1, image: 1 } },
            ],
            as: "reviewer",
          },
        },
        {
          $lookup: {
            from: "listings",
            let: { listingId: "$listingId" },
            pipeline: [
              { $match: { $expr: { $eq: [{ $toString: "$_id" }, "$$listingId"] } } },
              { $project: { title: 1 } },
            ],
            as: "listing",
          },
        },
        {
          $project: {
            _id: 1,
            rating: 1,
            comment: 1,
            reviewerName: { $ifNull: [{ $arrayElemAt: ["$reviewer.name", 0] }, "Bechedaw buyer"] },
            reviewerImage: { $arrayElemAt: ["$reviewer.image", 0] },
            listingTitle: { $ifNull: [{ $arrayElemAt: ["$listing.title", 0] }, "Community find"] },
          },
        },
      ])
      .toArray();
    res.json({ success: true, data: testimonials });
  }),
);

catalogRouter.get(
  "/listings/:id",
  asyncRoute(async (req, res) => {
    const routeId = routeParam(req, "id");
    if (!ObjectId.isValid(routeId))
      throw new HttpError(400, "Invalid listing id.");
    const listing = await db()
      .collection<ListingRecord>("listings")
      .findOneAndUpdate(
        {
          _id: new ObjectId(routeId),
          status: { $in: ["approved", "active"] },
          sellerSuspended: { $ne: true },
          deletedAt: { $exists: false },
        },
        { $inc: { views: 1 } },
        { returnDocument: "after" },
      );
    if (!listing) throw new HttpError(404, "Listing not found.");
    const [category, seller, reviews] = await Promise.all([
      db()
        .collection("categories")
        .findOne({ _id: asObjectId(listing.categoryId) }),
      findUser(listing.sellerId),
      db()
        .collection("reviews")
        .find({ sellerId: listing.sellerId })
        .sort({ createdAt: -1 })
        .limit(20)
        .toArray(),
    ]);
    res.json({
      success: true,
      data: {
        ...listing,
        categoryName: category?.name ?? "Marketplace",
        seller: seller ? safeUser(seller) : null,
        reviews,
        averageRating: reviews.length
          ? reviews.reduce((sum, review) => sum + Number(review.rating), 0) /
            reviews.length
          : 0,
      },
    });
  }),
);

catalogRouter.post(
  "/listings",
  authenticate,
  allowRoles("seller"),
  asyncRoute(async (req, res) => {
    const body = parseBody(
      z.object({
        title: z.string().trim().min(5).max(100),
        description: z.string().trim().min(20).max(5000),
        images: z.array(z.string().url()).min(1).max(8),
        price: z.number().positive().max(100000000),
        categoryId: z.string().min(1),
        condition: z.enum(["new", "like-new", "used", "refurbished"]),
        location: z.string().trim().min(2).max(120),
      }),
      req.body,
    );
    const category = await db()
      .collection("categories")
      .findOne({ _id: asObjectId(body.categoryId), isActive: { $ne: false } });
    if (!category) throw new HttpError(400, "Choose an active category.");
    const now = new Date();
    const result = await db()
      .collection("listings")
      .insertOne({
        ...body,
        sellerId: userId(req),
        status: "pending",
        isFeatured: false,
        views: 0,
        createdAt: now,
        updatedAt: now,
      });
    await notifyAdmins(
      "New listing awaiting review",
      `${body.title} needs approval.`,
      "listing",
      result.insertedId.toString(),
    );
    res.status(201).json({
      success: true,
      data: { id: result.insertedId.toString(), status: "pending" },
      message: "Listing submitted for admin review.",
    });
  }),
);

catalogRouter.patch(
  "/listings/:id",
  authenticate,
  allowRoles("seller"),
  asyncRoute(async (req, res) => {
    const id = parseId(routeParam(req, "id"), "listing");
    const listing = await db()
      .collection<ListingRecord>("listings")
      .findOne({
        _id: id,
        sellerId: userId(req),
        deletedAt: { $exists: false },
      });
    if (!listing) throw new HttpError(404, "Listing not found.");
    const hasConfirmedOrder = await db()
      .collection("orders")
      .findOne({
        listingId: id.toString(),
        status: { $in: ["confirmed", "shipped", "delivered"] },
      });
    if ((listing as unknown as { reservedOrderId?: string }).reservedOrderId)
      throw new HttpError(
        409,
        "This listing has an active checkout. Try again after it expires.",
      );
    if (hasConfirmedOrder)
      throw new HttpError(
        409,
        "This listing has an order in progress and cannot be edited.",
      );
    const body = parseBody(
      z.object({
        title: z.string().trim().min(5).max(100).optional(),
        description: z.string().trim().min(20).max(5000).optional(),
        images: z.array(z.string().url()).min(1).max(8).optional(),
        price: z.number().positive().max(100000000).optional(),
        categoryId: z.string().min(1).optional(),
        condition: z
          .enum(["new", "like-new", "used", "refurbished"])
          .optional(),
        location: z.string().trim().min(2).max(120).optional(),
      }),
      req.body,
    );
    if (!Object.keys(body).length)
      throw new HttpError(400, "Provide listing changes.");
    if (
      body.categoryId &&
      !(await db()
        .collection("categories")
        .findOne({
          _id: asObjectId(body.categoryId),
          isActive: { $ne: false },
        }))
    )
      throw new HttpError(400, "Choose an active category.");
    const updated = await db()
      .collection("listings")
      .updateOne(
        { _id: id, reservedOrderId: { $exists: false } },
        { $set: { ...body, status: "pending", updatedAt: new Date() } },
      );
    if (!updated.matchedCount)
      throw new HttpError(
        409,
        "A checkout has started for this listing. Reload before editing.",
      );
    if (typeof body.price === "number" && body.price < Number(listing.price)) {
      const oldPrice = Number(listing.price);
      const newPrice = body.price;
      const watchers = await db()
        .collection<{ id?: string; _id?: ObjectId; email?: string; name?: string }>(
          "users",
        )
        .find({ wishlist: id.toString() })
        .project({ id: 1, _id: 1, email: 1, name: 1 })
        .limit(500)
        .toArray()
        .then((rows) =>
          rows.filter((row) => String(row.id ?? row._id) !== userId(req)),
        );
      const now = new Date();
      if (watchers.length) {
        await db()
          .collection("notifications")
          .insertMany(
            watchers.map((watcher) => ({
              userId: String(watcher.id ?? watcher._id),
              title: "Wishlist price drop",
              message: `${listing.title} dropped from ৳${oldPrice.toLocaleString()} to ৳${newPrice.toLocaleString()}.`,
              type: "price-drop",
              referenceId: id.toString(),
              read: false,
              createdAt: now,
            })),
          );
        await Promise.all(watchers.map(async (watcher) => {
          const watcherId = String(watcher.id ?? watcher._id);
          await sendUserEmail(watcherId, {
            subject: `Price drop: ${listing.title}`,
            text: `Good news${watcher.name ? `, ${watcher.name}` : ""}!\n\n${listing.title} on your Bechedaw wishlist is now ৳${newPrice.toLocaleString()} (was ৳${oldPrice.toLocaleString()}).\n\nOpen the listing to see the updated details.`,
          }).catch(() => false);
        }));
      }
    }
    res.json({ success: true, message: "Changes submitted for approval." });
  }),
);

catalogRouter.delete(
  "/listings/:id",
  authenticate,
  allowRoles("seller"),
  asyncRoute(async (req, res) => {
    const id = parseId(routeParam(req, "id"), "listing");
    const reserved = await db()
      .collection("listings")
      .findOne({ _id: id, reservedOrderId: { $exists: true } });
    if (reserved)
      throw new HttpError(
        409,
        "Wait for the active checkout to complete before removing this listing.",
      );
    const result = await db()
      .collection("listings")
      .updateOne(
        { _id: id, sellerId: userId(req), deletedAt: { $exists: false } },
        { $set: { deletedAt: new Date(), updatedAt: new Date() } },
      );
    if (!result.matchedCount) throw new HttpError(404, "Listing not found.");
    res.json({
      success: true,
      message: "Listing removed from the marketplace.",
    });
  }),
);

function escapeRegex(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
function parseId(value: string, label: string) {
  if (!ObjectId.isValid(value))
    throw new HttpError(400, `Invalid ${label} id.`);
  return new ObjectId(value);
}
function asObjectId(value: string) {
  return parseId(value, "category");
}
function userId(req: Parameters<typeof authenticate>[0]) {
  return req.authUser?.id ?? req.authUser?._id?.toString() ?? "";
}
function safeUser(user: Record<string, unknown>) {
  return {
    id: String(user.id ?? user._id),
    name: user.name,
    image: user.image,
    role: user.role,
    businessName: user.businessName,
  };
}
async function findUser(id: string) {
  const conditions: Record<string, unknown>[] = [{ id }, { _id: id }];
  if (ObjectId.isValid(id)) conditions.push({ _id: new ObjectId(id) });
  return db().collection("users").findOne({ $or: conditions });
}
async function notifyAdmins(
  title: string,
  message: string,
  type: string,
  referenceId: string,
) {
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
          title,
          message,
          type,
          referenceId,
          read: false,
          createdAt: new Date(),
        })),
      );
}

import { Router } from "express";
import { db } from "../db/mongo.js";
import { authenticate } from "../middleware/auth.js";
import { asyncRoute } from "../utils/http.js";
export const analyticsRouter = Router();
analyticsRouter.get(
  "/analytics",
  authenticate,
  asyncRoute(async (req, res) => {
    const user = req.authUser!;
    const id = user.id ?? String(user._id);
    const admin = user.role === "admin";
    const seller = user.role === "seller" && user.sellerStatus === "approved";
    const orderMatch = admin ? {} : seller ? { sellerId: id } : { buyerId: id };
    const listingMatch = admin
      ? { deletedAt: { $exists: false } }
      : { sellerId: id, deletedAt: { $exists: false } };
    const [
      monthlyRevenue,
      listingStatuses,
      popularCategories,
      monthlyListings,
      approvals,
    ] = await Promise.all([
      db()
        .collection("orders")
        .aggregate([
          { $match: orderMatch },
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
          { $limit: 12 },
        ])
        .toArray(),
      db()
        .collection("listings")
        .aggregate([
          { $match: listingMatch },
          { $group: { _id: "$status", count: { $sum: 1 } } },
          { $sort: { count: -1 } },
        ])
        .toArray(),
      db()
        .collection("listings")
        .aggregate([
          { $match: listingMatch },
          { $group: { _id: "$categoryId", count: { $sum: 1 } } },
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
          {
            $project: {
              _id: 1,
              count: 1,
              name: { $arrayElemAt: ["$category.name", 0] },
            },
          },
          { $sort: { count: -1 } },
          { $limit: 6 },
        ])
        .toArray(),
      db()
        .collection("listings")
        .aggregate([
          { $match: listingMatch },
          {
            $group: {
              _id: { $dateToString: { format: "%Y-%m", date: "$createdAt" } },
              count: { $sum: 1 },
            },
          },
          { $sort: { _id: 1 } },
          { $limit: 12 },
        ])
        .toArray(),
      admin
        ? db()
            .collection("sellerApplications")
            .aggregate([{ $group: { _id: "$status", count: { $sum: 1 } } }])
            .toArray()
        : Promise.resolve([]),
    ]);
    res.json({
      success: true,
      data: {
        monthlyRevenue,
        listingStatuses,
        popularCategories,
        monthlyListings,
        approvals,
      },
    });
  }),
);

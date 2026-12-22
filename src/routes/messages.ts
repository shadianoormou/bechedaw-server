import { Router } from "express";
import { ObjectId } from "mongodb";
import { z } from "zod";
import { db } from "../db/mongo.js";
import { authenticate } from "../middleware/auth.js";
import { sendEmailNotification } from "../services/email.js";
import { asyncRoute, HttpError, parseBody } from "../utils/http.js";

export const messagesRouter = Router();
messagesRouter.use(authenticate);

messagesRouter.get(
  "/threads",
  asyncRoute(async (req, res) => {
    const me = idOf(req.authUser!);
    const rows = await db()
      .collection("messages")
      .find({ $or: [{ senderId: me }, { recipientId: me }] })
      .sort({ createdAt: -1 })
      .limit(300)
      .toArray();
    const byUser = new Map<string, (typeof rows)[number]>();
    for (const row of rows) {
      const other = row.senderId === me ? row.recipientId : row.senderId;
      if (!byUser.has(other)) byUser.set(other, row);
    }
    const ids = [...byUser.keys()].filter((id) => ObjectId.isValid(id));
    const users = await db()
      .collection("users")
      .find({ _id: { $in: ids.map((id) => new ObjectId(id)) } })
      .project({ name: 1, image: 1, businessName: 1 })
      .toArray();
    const userById = new Map(users.map((user) => [user._id.toString(), user]));
    res.json({
      success: true,
      data: [...byUser.entries()].map(([userId, message]) => ({
        userId,
        user: userById.get(userId) ?? null,
        lastMessage: message.body,
        createdAt: message.createdAt,
        unread: message.recipientId === me && !message.readAt,
      })),
    });
  }),
);

messagesRouter.get(
  "/with/:userId",
  asyncRoute(async (req, res) => {
    const me = idOf(req.authUser!);
    const other = req.params.userId;
    if (typeof other !== "string" || !ObjectId.isValid(other))
      throw new HttpError(400, "Invalid member id.");
    const messages = await db()
      .collection("messages")
      .find({
        $or: [
          { senderId: me, recipientId: other },
          { senderId: other, recipientId: me },
        ],
      })
      .sort({ createdAt: -1, _id: -1 })
      .limit(200)
      .toArray();
    await db().collection("messages").updateMany(
      { senderId: other, recipientId: me, readAt: { $exists: false } },
      { $set: { readAt: new Date() } },
    );
    res.json({ success: true, data: messages.reverse() });
  }),
);

messagesRouter.post(
  "/",
  asyncRoute(async (req, res) => {
    const body = parseBody(
      z.object({
        recipientId: z.string().refine(ObjectId.isValid, "Invalid recipient."),
        body: z.string().trim().min(1).max(2000),
        listingId: z.string().optional(),
        orderId: z.string().optional(),
      }),
      req.body,
    );
    const senderId = idOf(req.authUser!);
    if (senderId === body.recipientId)
      throw new HttpError(400, "You cannot message yourself.");
    const recipient = await db().collection("users").findOne({ _id: new ObjectId(body.recipientId) });
    if (!recipient) throw new HttpError(404, "Recipient not found.");
    if (recipient.isBanned) throw new HttpError(403, "This member is unavailable.");
    if (body.listingId) {
      if (!ObjectId.isValid(body.listingId)) throw new HttpError(400, "Invalid listing.");
      const listing = await db().collection("listings").findOne({
        _id: new ObjectId(body.listingId),
        sellerId: body.recipientId,
        deletedAt: { $exists: false },
        sellerSuspended: { $ne: true },
        status: { $in: ["approved", "active"] },
      });
      if (!listing) throw new HttpError(404, "This seller's listing is unavailable.");
    }
    if (body.orderId) {
      if (!ObjectId.isValid(body.orderId)) throw new HttpError(400, "Invalid order.");
      const order = await db().collection("orders").findOne({
        _id: new ObjectId(body.orderId),
        $or: [
          { buyerId: senderId, sellerId: body.recipientId },
          { sellerId: senderId, buyerId: body.recipientId },
        ],
      });
      if (!order) throw new HttpError(403, "You cannot message about this order.");
    }
    const createdAt = new Date();
    await db().collection("messages").insertOne({
      senderId,
      recipientId: body.recipientId,
      listingId: body.listingId,
      orderId: body.orderId,
      body: body.body,
      createdAt,
    });
    await db().collection("notifications").insertOne({
      userId: body.recipientId,
      title: "New marketplace message",
      message: `${req.authUser!.name} sent you a message.`,
      type: "message",
      referenceId: senderId,
      read: false,
      createdAt,
    });
    await sendEmailNotification({
      to: recipient.email,
      subject: "You have a new Bechedaw message",
      text: `${req.authUser!.name} sent you a new message on Bechedaw:\n\n${body.body}`,
    }).catch(() => false);
    res.status(201).json({ success: true, message: "Message sent." });
  }),
);

function idOf(user: { id?: string; _id?: ObjectId }) {
  return user.id ?? user._id?.toString() ?? "";
}

import { Router } from "express";
import { z } from "zod";
import { db } from "../db/mongo.js";
import { asyncRoute, parseBody } from "../utils/http.js";

export const contactRouter = Router();
contactRouter.post(
  "/contact",
  asyncRoute(async (req, res) => {
    const body = parseBody(
      z.object({
        name: z.string().trim().min(2).max(100),
        email: z.string().email().max(254),
        message: z.string().trim().min(10).max(2000),
      }),
      req.body,
    );
    const now = new Date();
    await db()
      .collection("contactMessages")
      .insertOne({ ...body, status: "new", createdAt: now });
    res
      .status(201)
      .json({
        success: true,
        message: "Your note has been sent to the support team.",
      });
  }),
);

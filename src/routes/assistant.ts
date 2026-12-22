import { generateText } from "ai";
import { GoogleGenAI } from "@google/genai";
import { Router } from "express";
import { z } from "zod";
import { db } from "../db/mongo.js";
import { env } from "../config/env.js";
import type { ListingRecord } from "../types/index.js";
import { asyncRoute, parseBody } from "../utils/http.js";

export const assistantRouter = Router();

assistantRouter.post(
  "/chat",
  asyncRoute(async (req, res) => {
    const { message } = parseBody(
      z.object({ message: z.string().trim().min(2).max(1200) }),
      req.body,
    );
    const faq = answerFaq(message);
    if (faq)
      return res.json({ success: true, data: { answer: faq, listings: [] } });
    const intent = await understandRequest(message);
    const filter: Record<string, unknown> = {
      status: { $in: ["approved", "active"] },
      deletedAt: { $exists: false },
      sellerSuspended: { $ne: true },
    };
    if (intent.query)
      filter.$or = [
        { title: regex(intent.query) },
        { description: regex(intent.query) },
      ];
    if (intent.category) {
      const category = await db()
        .collection("categories")
        .findOne({ name: regex(intent.category), isActive: { $ne: false } });
      if (category) filter.categoryId = category._id.toString();
    }
    if (intent.location) filter.location = regex(intent.location);
    if (intent.condition) filter.condition = intent.condition;
    if (intent.maxPrice) filter.price = { $lte: intent.maxPrice };
    const listings = await db()
      .collection<ListingRecord>("listings")
      .find(filter)
      .sort({ isFeatured: -1, views: -1, createdAt: -1 })
      .limit(5)
      .toArray();

    const answer = listings.length
      ? `I found ${listings.length} matching listing${listings.length === 1 ? "" : "s"} from Bechedaw's approved marketplace. Here are the closest matches.`
      : "I could not find a matching approved listing yet. Try another product name, category, location, or price range.";
    res.json({
      success: true,
      data: {
        answer,
        engine: intent.engine ?? "local-search",
        providerStatus: intent.providerStatus ?? "available",
        listings: listings.map((item) => ({
          id: item._id.toString(),
          title: item.title,
          price: item.price,
          condition: item.condition,
          location: item.location,
          image: item.images?.[0] ?? "",
          category: item.categoryName ?? "Marketplace",
        })),
      },
    });
  }),
);

async function understandRequest(message: string): Promise<{
  query?: string;
  category?: string;
  location?: string;
  condition?: ListingRecord["condition"];
  maxPrice?: number;
  engine?: string;
  providerStatus?: string;
}> {
  const fallback = parseRequest(message);
  if (
    !env.XAI_API_KEY &&
    !env.GEMINI_API_KEY &&
    process.env.AI_GATEWAY_ENABLED !== "true"
  )
    return {
      ...fallback,
      engine: "local-search",
      providerStatus: "not-configured",
    };
  try {
    const prompt = `Extract marketplace search filters from the user message. Return only JSON with keys query, category, location, condition, maxPrice. Use null for unknown values. condition must be new, like-new, used, refurbished, or null. maxPrice is a number in BDT or null. Never invent a product. User message: ${message}`;
    let text: string | undefined;
    let engine: "grok" | "gemini" | "gemini-via-gateway";
    if (env.XAI_API_KEY) {
      text = await extractWithGrok(prompt);
      engine = "grok";
    } else if (env.GEMINI_API_KEY) {
      const ai = new GoogleGenAI({ apiKey: env.GEMINI_API_KEY });
      text = (
        await ai.models.generateContent({
          model: env.GEMINI_MODEL,
          contents: prompt,
        })
      ).text;
      engine = "gemini";
    } else {
      text = (
        await generateText({
          model: process.env.AI_GATEWAY_MODEL ?? "google/gemini-2.5-flash",
          prompt,
          maxOutputTokens: 512,
          maxRetries: 0,
          providerOptions: {
            google: { thinkingConfig: { thinkingBudget: 0 } },
          },
          abortSignal: AbortSignal.timeout(15000),
        })
      ).text;
      engine = "gemini-via-gateway";
    }
    const raw = text?.trim().replace(/^```json\s*|```$/g, "");
    if (!raw) return { ...fallback, providerStatus: "empty-output" };
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const safeCondition = ["new", "like-new", "used", "refurbished"].includes(
      String(parsed.condition),
    )
      ? (parsed.condition as ListingRecord["condition"])
      : undefined;
    return {
      engine,
      query: textValue(parsed.query),
      category: textValue(parsed.category) ?? fallback.category,
      location: textValue(parsed.location) ?? fallback.location,
      condition: safeCondition ?? fallback.condition,
      maxPrice: numberValue(parsed.maxPrice) ?? fallback.maxPrice,
    };
  } catch (error) {
    console.warn(
      "Model-backed assistant fallback used",
      error instanceof Error ? error.message : "unknown error",
    );
    const code =
      typeof error === "object" && error !== null && "statusCode" in error
        ? Number(error.statusCode)
        : 0;
    const providerStatus =
      error instanceof Error && /add a credit card/i.test(error.message)
        ? "account-verification-required"
        : error instanceof SyntaxError
          ? "invalid-output"
          : code === 401 || code === 403
            ? error instanceof Error &&
              error.message.includes("No authentication provided")
              ? "oidc-unavailable"
              : error instanceof Error &&
                  error.message.includes("Invalid OIDC token")
                ? "oidc-rejected"
                : "authentication-required"
            : code === 402
              ? "credits-required"
              : code === 429
                ? "rate-limited"
                : code >= 400
                  ? `provider-error-${code}`
                  : "provider-unavailable";
    const message =
      error instanceof Error ? error.message : "Provider request failed";
    await db()
      .collection<{
        _id: string;
        providerStatus: string;
        code: number;
        message: string;
        checkedAt: Date;
      }>("platformSettings")
      .updateOne(
        { _id: "assistant-status" },
        {
          $set: {
            providerStatus,
            code,
            message: message
              .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
              .replace(/eyJ[A-Za-z0-9_.-]+/g, "[redacted]")
              .slice(0, 1000),
            checkedAt: new Date(),
          },
        },
        { upsert: true },
      )
      .catch(() => undefined);
    return { ...fallback, providerStatus };
  }
}

async function extractWithGrok(prompt: string) {
  const response = await fetch("https://api.x.ai/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${env.XAI_API_KEY}`,
    },
    body: JSON.stringify({
      model: env.XAI_MODEL,
      messages: [
        {
          role: "system",
          content:
            "Extract marketplace filters. Follow the requested JSON schema exactly and do not add commentary.",
        },
        { role: "user", content: prompt },
      ],
      temperature: 0,
      max_tokens: 256,
      response_format: { type: "json_object" },
    }),
    signal: AbortSignal.timeout(15000),
  });
  const payload = (await response.json().catch(() => ({}))) as {
    choices?: Array<{ message?: { content?: string } }>;
    error?: { message?: string };
  };
  if (!response.ok) {
    const error = new Error(
      payload.error?.message ?? `xAI request failed with HTTP ${response.status}`,
    ) as Error & { statusCode: number };
    error.statusCode = response.status;
    throw error;
  }
  return payload.choices?.[0]?.message?.content;
}

function parseRequest(message: string): {
  query?: string;
  category?: string;
  condition?: ListingRecord["condition"];
  location?: string;
  maxPrice?: number;
} {
  const price =
    message.match(
      /(?:under|below|max(?:imum)?|within)\s*(?:৳|bdt\s*)?([\d,]+)/i,
    ) ?? message.match(/(?:৳|bdt)\s*([\d,]+)/i);
  const condition = message
    .match(/\b(new|like[- ]new|used|refurbished)\b/i)?.[1]
    ?.toLowerCase()
    .replace("like new", "like-new") as ListingRecord["condition"] | undefined;
  const location = message
    .match(/\b(?:in|near|around)\s+([a-z][a-z ]{1,40})/i)?.[1]
    ?.trim();
  const category = message
    .match(
      /\b(electronics?|phones?|furniture|vehicles?|cars?|books?|clothing|fashion|home(?: and living)?)\b/i,
    )?.[1]
    ?.trim();
  return {
    query: cleanQuery(message.replace(/\b(?:in|near|around)\s+[a-z ]+$/i, "")),
    category,
    condition,
    location,
    maxPrice: price?.[1] ? Number(price[1].replaceAll(",", "")) : undefined,
  };
}

function cleanQuery(message: string) {
  return message
    .replace(/(?:under|below|max(?:imum)?|within)\s*(?:৳|bdt\s*)?[\d,]+/i, "")
    .replace(/(?:৳|bdt)\s*[\d,]+/i, "")
    .replace(
      /\b(used|new|like[- ]new|refurbished|in|near|around|dhaka|bdt|taka|৳)\b/gi,
      " ",
    )
    .replace(
      /\b(i|need|a|an|the|find|show|me|please|looking|for|want|some|bdt)\b/gi,
      " ",
    )
    .replace(/[^a-z\d ]/gi, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 70);
}

function answerFaq(message: string) {
  const text = message.toLowerCase();
  if (/how.*(sell|start selling)|become.*seller/.test(text))
    return "To sell, create an account, apply to become a seller, and wait for admin approval. Approved sellers can publish listings, which are reviewed before appearing publicly.";
  if (/payment|pay securely|checkout/.test(text))
    return "Payments are processed through the configured gateway. Orders are confirmed only after the backend verifies the gateway response. Never send payment details in chat.";
  if (/review|rating/.test(text))
    return "Buyers can review a seller after the order is marked delivered. Each order can receive one review.";
  if (/condition/.test(text))
    return "Listings use the conditions New, Like new, Used, and Refurbished. Check the seller's description and photos before buying.";
  if (/buy|order/.test(text))
    return "Open an approved listing, review its details, and use Buy now to start checkout. Your order will appear in your dashboard after payment is verified.";
  return undefined;
}

function regex(value: string) {
  return {
    $regex: value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
    $options: "i",
  };
}
function textValue(value: unknown) {
  return typeof value === "string" && value.trim()
    ? value.trim().slice(0, 80)
    : undefined;
}
function numberValue(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.min(value, 100000000)
    : undefined;
}

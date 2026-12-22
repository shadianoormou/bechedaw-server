import { setupRouter } from "./routes/setup.js";
import { sslPaymentsRouter } from "./routes/ssl-payments.js";
import cors from "cors";
import express from "express";
import { rateLimit } from "express-rate-limit";
import helmet from "helmet";
import { env } from "./config/env.js";
import { closeDatabase, connectDatabase } from "./db/mongo.js";
import { errorHandler, notFound } from "./middleware/errors.js";
import { analyticsRouter } from "./routes/analytics.js";
import { accountRouter } from "./routes/account.js";
import { adminRouter } from "./routes/admin.js";
import { assistantRouter } from "./routes/assistant.js";
import { catalogRouter } from "./routes/catalog.js";
import { contactRouter } from "./routes/contact.js";
import { ordersRouter } from "./routes/orders.js";
import { paymentsRouter, stripeWebhook } from "./routes/payments.js";
import { messagesRouter } from "./routes/messages.js";
import { asyncRoute, HttpError } from "./utils/http.js";

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);
app.use(helmet());
app.use(
  cors({
    origin: env.FRONTEND_ORIGIN,
    credentials: true,
    methods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
  }),
);
app.use(
  asyncRoute(async (_req, _res, next) => {
    try {
      await connectDatabase();
      next();
    } catch {
      throw new HttpError(
        503,
        "The marketplace database is temporarily unavailable. Please try again shortly.",
      );
    }
  }),
);

// Stripe signs the exact raw bytes, so this route must be mounted before express.json().
app.post(
  "/api/payments/webhook",
  express.raw({ type: "application/json", limit: "1mb" }),
  asyncRoute(stripeWebhook),
);
app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: false, limit: "1mb" }));
app.use("/api/payments/ssl", sslPaymentsRouter);
app.use(
  "/api",
  rateLimit({
    windowMs: 60_000,
    limit: 180,
    standardHeaders: "draft-8",
    legacyHeaders: false,
  }),
);
app.use(
  "/api/assistant",
  rateLimit({
    windowMs: 60_000,
    limit: 20,
    standardHeaders: "draft-8",
    legacyHeaders: false,
  }),
);

app.get("/health", (_req, res) =>
  res.json({
    ok: true,
    service: "bechedaw-api",
    timestamp: new Date().toISOString(),
  }),
);
app.use("/api/setup", setupRouter);
app.use("/api", catalogRouter);
app.use("/api/account", accountRouter);
app.use("/api/account", analyticsRouter);
app.use("/api/orders", ordersRouter);
app.use("/api/messages", messagesRouter);
app.use("/api/payments", paymentsRouter);
app.use("/api/assistant", assistantRouter);
app.use("/api", contactRouter);
app.use("/api/admin", adminRouter);
app.use(notFound);
app.use(errorHandler);

export { app };
export default app;

if (!process.env.VERCEL && process.env.NODE_ENV !== "test") {
  const server = app.listen(env.PORT, () =>
    console.log(`Bechedaw API listening on port ${env.PORT}`),
  );
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.on(signal, () =>
      server.close(async () => {
        await closeDatabase();
        process.exit(0);
      }),
    );
}

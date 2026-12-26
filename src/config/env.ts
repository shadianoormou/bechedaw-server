import "dotenv/config";
import { z } from "zod";

const schema = z.object({
  BOOTSTRAP_TOKEN: z.string().min(32).optional(),
  BOOTSTRAP_ADMIN_EMAIL: z.string().email().optional(),
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),
  PORT: z.coerce.number().int().positive().default(4000),
  FRONTEND_ORIGIN: z.string().url().default("http://localhost:3000"),
  AUTH_ISSUER: z.string().url().default("http://localhost:3000"),
  AUTH_JWKS_URL: z
    .string()
    .url()
    .default("http://localhost:3000/api/auth/jwks"),
  MONGODB_URI: z.string().default("mongodb://127.0.0.1:27017"),
  MONGODB_DB: z.string().default("bechedaw"),
  PAYMENT_PROVIDER: z.enum(["stripe", "sslcommerz-sandbox"]).default("stripe"),
  SSL_STORE_ID: z.string().optional(),
  SSL_STORE_PASSWORD: z.string().optional(),
  STRIPE_SECRET_KEY: z.string().optional(),
  STRIPE_WEBHOOK_SECRET: z.string().optional(),
  PUBLIC_API_URL: z.string().url().default("http://localhost:4000"),
  GEMINI_API_KEY: z.string().optional(),
  GEMINI_MODEL: z.string().default("gemini-2.5-flash"),
  XAI_API_KEY: z.string().optional(),
  XAI_MODEL: z.string().default("grok-4.20-0309-non-reasoning"),
  RESEND_API_KEY: z.string().optional(),
  EMAIL_FROM: z.string().default("Bechedaw <notifications@bechedaw.com>"),
  SMTP_HOST: z.string().default("smtp.gmail.com"),
  SMTP_PORT: z.coerce.number().int().positive().default(465),
  SMTP_USER: z.string().email().optional(),
  SMTP_PASS: z.string().min(1).optional(),
  SMTP_FROM: z.string().optional(),
});

export const env = schema.parse(process.env);

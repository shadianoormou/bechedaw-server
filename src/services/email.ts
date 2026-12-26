import { env } from "../config/env.js";
import { db } from "../db/mongo.js";
import nodemailer from "nodemailer";
import { ObjectId } from "mongodb";

const smtpTransport = env.SMTP_USER && env.SMTP_PASS
  ? nodemailer.createTransport({
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      secure: env.SMTP_PORT === 465,
      auth: { user: env.SMTP_USER, pass: env.SMTP_PASS },
    })
  : null;

export async function sendEmailNotification(input: {
  to: string;
  subject: string;
  text: string;
}) {
  const outbox = db().collection("emailDeliveries");
  const record = await outbox.insertOne({
    to: input.to,
    subject: input.subject,
    text: input.text,
    status: smtpTransport || env.RESEND_API_KEY ? "sending" : "pending_configuration",
    createdAt: new Date(),
  });
  if (!smtpTransport && !env.RESEND_API_KEY) return false;
  try {
    if (smtpTransport) {
      const result = await smtpTransport.sendMail({
        from: env.SMTP_FROM ?? env.SMTP_USER,
        to: input.to,
        subject: input.subject,
        text: input.text,
      });
      await outbox.updateOne({ _id: record.insertedId }, { $set: {
        status: "accepted",
        providerId: result.messageId,
        provider: "smtp",
        updatedAt: new Date(),
      } });
      return true;
    }
    const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
      "Idempotency-Key": `bechedaw-${record.insertedId.toString()}`,
    },
    signal: AbortSignal.timeout(10_000),
    body: JSON.stringify({
      from: env.EMAIL_FROM,
      to: [input.to],
      subject: input.subject,
      text: input.text,
    }),
  });
    const result = await response.json().catch(() => ({})) as { id?: string };
    await outbox.updateOne({ _id: record.insertedId }, { $set: {
      status: response.ok ? "accepted" : "failed",
      providerId: result.id ?? null,
      httpStatus: response.status,
      updatedAt: new Date(),
    } });
    return response.ok;
  } catch {
    await outbox.updateOne({ _id: record.insertedId }, { $set: { status: "failed", updatedAt: new Date() } });
    return false;
  }
}

/** Send a lifecycle email to a marketplace member when their account has an address. */
export async function sendUserEmail(
  userId: string,
  input: Omit<Parameters<typeof sendEmailNotification>[0], "to">,
) {
  const conditions: Record<string, unknown>[] = [{ id: userId }];
  if (ObjectId.isValid(userId)) conditions.push({ _id: new ObjectId(userId) });
  const user = await db()
    .collection<{ email?: string }>("users")
    .findOne({ $or: conditions }, { projection: { email: 1 } });
  if (!user?.email) return false;
  return sendEmailNotification({ to: user.email, ...input });
}

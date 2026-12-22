import { env } from "../config/env.js";
import { db } from "../db/mongo.js";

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
    status: env.RESEND_API_KEY ? "sending" : "pending_configuration",
    createdAt: new Date(),
  });
  if (!env.RESEND_API_KEY) return false;
  try {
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

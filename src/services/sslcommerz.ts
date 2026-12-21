import { env } from "../config/env.js";
import { HttpError } from "../utils/http.js";
const base = "https://sandbox.sslcommerz.com";
async function sandboxRequest<T>(
  url: string,
  options?: RequestInit,
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, options);
  } catch (error) {
    const cause =
      error instanceof Error && "cause" in error ? error.cause : undefined;
    const code =
      typeof cause === "object" && cause !== null && "code" in cause
        ? String(cause.code)
        : error instanceof Error
          ? error.name
          : "unknown";
    console.warn("Sandbox gateway connection failed", code);
    throw new HttpError(
      502,
      `Sandbox gateway connection failed (${code}). Please try again.`,
    );
  }
  if (!response.ok)
    throw new HttpError(
      502,
      `Sandbox gateway returned HTTP ${response.status}.`,
    );
  try {
    return (await response.json()) as T;
  } catch {
    throw new HttpError(
      502,
      "Sandbox gateway returned an unreadable response. Please try again.",
    );
  }
}
function store() {
  if (!env.SSL_STORE_ID || !env.SSL_STORE_PASSWORD)
    throw new HttpError(503, "The sandbox payment service is not configured.");
  return { store_id: env.SSL_STORE_ID, store_passwd: env.SSL_STORE_PASSWORD };
}
export async function createSslSession(input: {
  orderId: string;
  amount: number;
  title: string;
  callbackToken: string;
}) {
  const callback = (outcome: string) =>
    `${env.PUBLIC_API_URL}/api/payments/ssl/${outcome}?order_id=${input.orderId}&state=${encodeURIComponent(input.callbackToken)}`;
  const data = await sandboxRequest<{
    status?: string;
    GatewayPageURL?: string;
    sessionkey?: string;
  }>(`${base}/gwprocess/v4/api.php`, {
    method: "POST",
    body: new URLSearchParams({
      ...store(),
      total_amount: input.amount.toFixed(2),
      currency: "BDT",
      tran_id: input.orderId,
      success_url: callback("success"),
      fail_url: callback("fail"),
      cancel_url: callback("cancel"),
      ipn_url: callback("ipn"),
      cus_name: "Bechedaw Demo Buyer",
      cus_email: "buyer@bechedaw.demo",
      cus_add1: "Demonstration address",
      cus_city: "Dhaka",
      cus_country: "Bangladesh",
      cus_phone: "01711111111",
      shipping_method: "NO",
      product_name: input.title,
      product_category: "Demonstration inventory",
      product_profile: "general",
    }),
    signal: AbortSignal.timeout(20000),
  });
  if (data.status !== "SUCCESS" || !data.GatewayPageURL || !data.sessionkey)
    throw new HttpError(
      502,
      "The sandbox gateway could not start checkout. Please try again.",
    );
  const url = new URL(data.GatewayPageURL);
  if (url.protocol !== "https:" || url.hostname !== "sandbox.sslcommerz.com")
    throw new HttpError(502, "Unexpected sandbox checkout destination.");
  return { id: data.sessionkey, url: url.toString() };
}
export async function validateSslPayment(validationId: string) {
  const url = new URL(`${base}/validator/api/validationserverAPI.php`);
  url.search = new URLSearchParams({
    ...store(),
    val_id: validationId,
    format: "json",
  }).toString();
  const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
  const data = (await response.json()) as Record<string, string>;
  if (
    !response.ok ||
    !["VALID", "VALIDATED"].includes(data.status ?? "") ||
    data.store_id !== env.SSL_STORE_ID
  )
    throw new HttpError(
      409,
      "The payment could not be verified with the sandbox gateway.",
    );
  return data;
}
export async function refundSslPayment(
  transactionId: string,
  amount: number,
  reference: string,
) {
  const url = new URL(`${base}/validator/api/merchantTransIDvalidationAPI.php`);
  url.search = new URLSearchParams({
    ...store(),
    bank_tran_id: transactionId,
    refund_trans_id: reference,
    refund_amount: amount.toFixed(2),
    refund_remarks: "Demo order refund",
    v: "1",
    format: "json",
  }).toString();
  const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
  const data = (await response.json()) as Record<string, string>;
  if (
    !response.ok ||
    data.APIConnect !== "DONE" ||
    !["success", "refunded", "pending"].includes(
      (data.status ?? "").toLowerCase(),
    )
  )
    throw new HttpError(
      502,
      "The sandbox gateway did not confirm this refund.",
    );
  return data;
}
export async function getSslRefund(reference: string) {
  const url = new URL(`${base}/validator/api/merchantTransIDvalidationAPI.php`);
  url.search = new URLSearchParams({
    ...store(),
    refund_ref_id: reference,
    format: "json",
  }).toString();
  const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
  const data = (await response.json()) as Record<string, string>;
  if (!response.ok || data.APIConnect !== "DONE")
    throw new HttpError(
      502,
      "The sandbox refund status could not be confirmed.",
    );
  return data;
}

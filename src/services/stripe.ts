import Stripe from "stripe";
import { env } from "../config/env.js";
import { HttpError } from "../utils/http.js";
let instance: Stripe | undefined;
export function stripeGateway() {
  if (!env.STRIPE_SECRET_KEY)
    throw new HttpError(
      503,
      "Checkout is temporarily unavailable. Please contact support.",
    );
  return (instance ??= new Stripe(env.STRIPE_SECRET_KEY));
}

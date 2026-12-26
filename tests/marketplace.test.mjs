import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { ObjectId } from "mongodb";
import { generateKeyPair, exportJWK, SignJWT } from "jose";
import Stripe from "stripe";

let replica, api, jwksServer, database, gateway, base, keys;
const tokens = {};
const issuer = "http://localhost:3000";
const categoryId = new ObjectId();
const photo = "https://images.unsplash.com/photo-1516035069371-29a1b244cc32";
const draft = {
  title: "Used camera in Dhaka",
  description: "A carefully used camera with original accessories.",
  images: [photo],
  price: 12000,
  categoryId: String(categoryId),
  condition: "used",
  location: "Dhaka",
};
let listingId, orderId;
async function request(
  path,
  { role, method = "GET", body, headers = {} } = {},
) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(body ? { "content-type": "application/json" } : {}),
      ...(role ? { authorization: `Bearer ${tokens[role]}` } : {}),
      ...headers,
    },
    body:
      body === undefined
        ? undefined
        : typeof body === "string"
          ? body
          : JSON.stringify(body),
  });
  return {
    status: response.status,
    data: await response.json().catch(() => ({})),
  };
}
before(
  async () => {
    replica = await MongoMemoryReplSet.create({
      replSet: { count: 1 },
      binary: { version: "8.0.17" },
    });
    process.env.BOOTSTRAP_TOKEN = "local_fixture_bootstrap_token_32_characters";
    process.env.BOOTSTRAP_ADMIN_EMAIL = "admin@test.invalid";
    process.env.NODE_ENV = "test";
    process.env.MONGODB_URI = replica.getUri();
    process.env.MONGODB_DB = "bechedaw_integration";
    process.env.STRIPE_SECRET_KEY = "sk_test_local_fixture";
    process.env.STRIPE_WEBHOOK_SECRET = "whsec_local_fixture";
    process.env.AUTH_ISSUER = issuer;
    keys = await generateKeyPair("RS256");
    const publicKey = await exportJWK(keys.publicKey);
    publicKey.kid = "integration";
    publicKey.alg = "RS256";
    jwksServer = createServer((_req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ keys: [publicKey] }));
    }).listen(0, "127.0.0.1");
    await new Promise((resolve) => jwksServer.once("listening", resolve));
    process.env.AUTH_JWKS_URL = `http://127.0.0.1:${jwksServer.address().port}/jwks`;
    const { connectDatabase } = await import("../dist/db/mongo.js");
    database = await connectDatabase();
    for (const [role, sellerStatus] of [
      ["admin", "none"],
      ["user", "none"],
      ["seller", "approved"],
      ["pending", "pending"],
      ["other", "approved"],
    ]) {
      await database.collection("users").insertOne({
        id: role,
        name: `Test ${role}`,
        email: `${role}@test.invalid`,
        role: ["pending", "other"].includes(role) ? "seller" : role,
        sellerStatus,
        isBanned: false,
        createdAt: new Date(),
      });
      tokens[role] = await new SignJWT({})
        .setProtectedHeader({ alg: "RS256", kid: "integration" })
        .setSubject(role)
        .setIssuer(issuer)
        .setAudience(issuer)
        .setExpirationTime("1h")
        .sign(keys.privateKey);
    }
    await database.collection("categories").insertOne({
      _id: categoryId,
      name: "Electronics",
      image: photo,
      description: "Tech",
      isActive: true,
    });
    const { stripeGateway } = await import("../dist/services/stripe.js");
    gateway = stripeGateway();
    gateway.checkout.sessions.create = async (input) => ({
      id: `cs_${input.metadata.orderId}`,
      url: "https://checkout.stripe.com/c/pay/local-fixture",
      status: "open",
    });
    gateway.checkout.sessions.retrieve = async (id) => ({
      id,
      url: "https://checkout.stripe.com/c/pay/local-fixture",
      status: "open",
    });
    gateway.checkout.sessions.expire = async (id) => ({
      id,
      status: "expired",
    });
    const { app } = await import("../dist/index.js");
    api = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => api.once("listening", resolve));
    base = `http://127.0.0.1:${api.address().port}`;
  },
  { timeout: 180000 },
);
after(async () => {
  await new Promise((resolve) => api?.close(resolve) ?? resolve());
  await new Promise((resolve) => jwksServer?.close(resolve) ?? resolve());
  const { closeDatabase } = await import("../dist/db/mongo.js");
  await closeDatabase();
  await replica?.stop();
});

test("messaging protects private conversations and refreshes read state", async () => {
  const buyer = await database.collection("users").findOne({ id: "user" });
  const seller = await database.collection("users").findOne({ id: "seller" });
  const senderId = "user";
  const recipientId = seller._id.toString();
  assert.equal((await request("/api/messages/threads")).status, 401);
  const send = await request("/api/messages", {
    role: "user", method: "POST", body: { recipientId, body: "Is this find still available?" },
  });
  assert.equal(send.status, 201);
  const mine = await request(`/api/messages/with/${recipientId}`, { role: "user" });
  assert.equal(mine.data.data.length, 1);
  assert.equal(mine.data.data[0].senderId, senderId);
  const outsider = await request(`/api/messages/with/${recipientId}`, { role: "other" });
  assert.equal(outsider.data.data.length, 0);
  const threads = await request("/api/messages/threads", { role: "user" });
  assert.equal(threads.data.data[0].user.email, undefined);
  assert.equal(threads.data.data[0].user.name, "Test seller");
  const banned = await database.collection("users").insertOne({name:"Suspended", email:"banned@test.invalid", isBanned:true});
  assert.equal((await request("/api/messages", {role:"user", method:"POST", body:{recipientId:banned.insertedId.toString(), body:"Hi"}})).status, 403);
  const forgedOrder = await request("/api/messages", {role:"user", method:"POST", body:{recipientId, body:"Hello", orderId:new ObjectId().toString()}});
  assert.equal(forgedOrder.status, 403);
  // Use the actual ObjectId identity for an incoming message to test its read marker.
  await database.collection("messages").insertOne({senderId: recipientId, recipientId: "user", body:"Yes, available", createdAt:new Date()});
  await request(`/api/messages/with/${recipientId}`, {role:"user"});
  const read = await database.collection("messages").findOne({senderId:recipientId, recipientId:"user"});
  assert.ok(read.readAt instanceof Date);
  await database.collection("messages").deleteMany({$or:[{senderId},{recipientId:senderId}]});
  await database.collection("users").deleteOne({_id:banned.insertedId});
});

test("health and unauthenticated role gates", async () => {
  assert.equal((await request("/health")).status, 200);
  assert.equal((await request("/api/account/me")).status, 401);
  assert.equal(
    (await request("/api/admin/users", { role: "user" })).status,
    403,
  );
  assert.equal(
    (
      await request("/api/listings", {
        role: "pending",
        method: "POST",
        body: draft,
      })
    ).status,
    403,
  );
});
test("seller creates pending listing; ownership and public moderation hold", async () => {
  const result = await request("/api/listings", {
    role: "seller",
    method: "POST",
    body: draft,
  });
  assert.equal(result.status, 201);
  listingId = result.data.data.id;
  assert.equal((await request(`/api/listings/${listingId}`)).status, 404);
  assert.equal(
    (
      await request(`/api/listings/${listingId}`, {
        role: "other",
        method: "PATCH",
        body: { title: "Steal this record" },
      })
    ).status,
    404,
  );
  assert.equal(
    (
      await request(`/api/admin/listings/${listingId}`, {
        role: "admin",
        method: "PATCH",
        body: { status: "approved", isFeatured: true },
      })
    ).status,
    200,
  );
  assert.equal((await request(`/api/listings/${listingId}`)).status, 200);
});
test("backend filters, price ordering, two-page pagination and malformed queries", async () => {
  await database.collection("listings").insertMany(
    Array.from({ length: 14 }, (_, i) => ({
      ...draft,
      title: `Camera ${i}`,
      price: 1000 + i * 100,
      sellerId: "seller",
      status: "approved",
      isFeatured: false,
      views: i,
      createdAt: new Date(),
      updatedAt: new Date(),
    })),
  );
  const first = await request(
    "/api/listings?limit=6&page=1&minPrice=1000&maxPrice=4000&sort=price-asc&condition=used&location=Dhaka",
  );
  const second = await request(
    "/api/listings?limit=6&page=2&minPrice=1000&maxPrice=4000&sort=price-asc&condition=used&location=Dhaka",
  );
  assert.equal(first.data.pagination.pages, 3);
  assert.equal(first.data.data.length, 6);
  assert.notEqual(first.data.data[0]._id, second.data.data[0]._id);
  assert.ok(first.data.data[0].price < second.data.data[0].price);
  assert.equal((await request("/api/listings?page=-2")).status, 400);
  assert.equal(
    (await request("/api/listings?minPrice=1000&maxPrice=10")).status,
    400,
  );
});
test("wishlist, profile and record validation", async () => {
  assert.equal(
    (
      await request(`/api/account/wishlist/${listingId}`, {
        role: "user",
        method: "POST",
      })
    ).status,
    200,
  );
  assert.equal(
    (await request("/api/account/wishlist", { role: "user" })).data.data.length,
    1,
  );
  assert.equal(
    (
      await request("/api/account/me", {
        role: "user",
        method: "PATCH",
        body: {
          name: "Updated Buyer",
          phone: "01700000000",
          address: "Dhaka, Bangladesh",
          role: "admin",
        },
      })
    ).status,
    200,
  );
  assert.equal(
    (await request("/api/account/me", { role: "user" })).data.data.role,
    "user",
  );
  assert.equal(
    (
      await request(`/api/account/wishlist/${listingId}`, {
        role: "user",
        method: "DELETE",
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await request(`/api/admin/categories/${categoryId}`, {
        role: "admin",
        method: "DELETE",
      })
    ).status,
    409,
  );
});
test("checkout derives price from DB, retries same session, reserves against competing buyer", async () => {
  const result = await request("/api/orders/checkout", {
    role: "user",
    method: "POST",
    body: { listingId, shippingAddress: "Dhaka, Bangladesh", amount: 1 },
  });
  assert.equal(result.status, 201);
  orderId = result.data.data.orderId;
  assert.equal(
    (
      await database
        .collection("orders")
        .findOne({ _id: new ObjectId(orderId) })
    ).amount,
    12000,
  );
  const retry = await request("/api/orders/checkout", {
    role: "user",
    method: "POST",
    body: { listingId, shippingAddress: "Dhaka, Bangladesh" },
  });
  assert.equal(retry.data.data.orderId, orderId);
  assert.equal(
    (
      await request("/api/orders/checkout", {
        role: "other",
        method: "POST",
        body: { listingId, shippingAddress: "Dhaka, Bangladesh" },
      })
    ).status,
    409,
  );
  assert.equal(
    (await request(`/api/orders/${orderId}`, { role: "other" })).status,
    403,
  );
});
async function webhook(amount = 1200000, signature = true) {
  const payload = JSON.stringify({
    id: "evt_local_fixture",
    type: "checkout.session.completed",
    data: {
      object: {
        id: `cs_${orderId}`,
        metadata: { orderId },
        amount_total: amount,
        currency: "bdt",
        payment_status: "paid",
        payment_intent: "pi_local_fixture",
      },
    },
  });
  return request("/api/payments/webhook", {
    method: "POST",
    body: payload,
    headers: {
      "content-type": "application/json",
      "stripe-signature": signature
        ? Stripe.webhooks.generateTestHeaderString({
            payload,
            secret: "whsec_local_fixture",
          })
        : "invalid",
    },
  });
}
test("webhook rejects invalid signature and amount, then updates pending payment atomically and idempotently", async () => {
  assert.equal((await webhook(1200000, false)).status, 400);
  assert.equal((await webhook(1)).status, 409);
  assert.equal((await webhook()).status, 200);
  assert.equal((await webhook()).status, 200);
  const payment = await database.collection("payments").findOne({ orderId });
  assert.equal(payment.status, "paid");
  assert.equal(payment.gatewayPaymentIntentId, "pi_local_fixture");
  assert.equal(
    await database.collection("payments").countDocuments({ orderId }),
    1,
  );
  assert.equal(
    (await request(`/api/payments/${orderId}`, { role: "user" })).data.data
      .paymentStatus,
    "paid",
  );
  assert.equal(
    await database
      .collection("notifications")
      .countDocuments({ referenceId: orderId }),
    2,
  );
  assert.equal(
    await database.collection("emailDeliveries").countDocuments({
      subject: `Payment confirmed for Bechedaw order ${orderId}`,
    }),
    1,
  );
  assert.equal(
    await database.collection("emailDeliveries").countDocuments({
      subject: `New paid Bechedaw order ${orderId}`,
    }),
    1,
  );
});
test("paid order ships, buyer receives, only delivered buyer can review once", async () => {
  assert.equal(
    (
      await request(`/api/orders/${orderId}/review`, {
        role: "user",
        method: "POST",
        body: { rating: 5, comment: "A thoughtful community seller." },
      })
    ).status,
    409,
  );
  assert.equal(
    (
      await request(`/api/orders/${orderId}/status`, {
        role: "other",
        method: "PATCH",
        body: { status: "shipped" },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await request(`/api/orders/${orderId}/status`, {
        role: "seller",
        method: "PATCH",
        body: { status: "shipped" },
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await request(`/api/orders/${orderId}/status`, {
        role: "user",
        method: "PATCH",
        body: { status: "delivered" },
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await request(`/api/orders/${orderId}/review`, {
        role: "user",
        method: "POST",
        body: { rating: 5, comment: "A thoughtful community seller." },
      })
    ).status,
    201,
  );
  assert.equal(
    (
      await request(`/api/orders/${orderId}/review`, {
        role: "user",
        method: "POST",
        body: { rating: 5, comment: "A duplicate feedback request." },
      })
    ).status,
    409,
  );
  assert.equal(
    (await request("/api/account/reviews", { role: "user" })).data.data.length,
    1,
  );
});
test("seller application approval, ban gate, notification ownership and aggregate overview", async () => {
  const application = await request("/api/account/seller-application", {
    role: "user",
    method: "POST",
    body: {
      businessName: "New shop",
      businessDescription: "Thoughtful goods from our family home.",
    },
  });
  assert.equal(application.status, 201);
  const pending = await database
    .collection("sellerApplications")
    .findOne({ userId: "user" });
  assert.equal(
    (
      await request(`/api/admin/seller-applications/${pending._id}`, {
        role: "admin",
        method: "PATCH",
        body: { decision: "approved" },
      })
    ).status,
    200,
  );
  assert.equal(
    (await request("/api/account/me", { role: "user" })).data.data.sellerStatus,
    "approved",
  );
  assert.equal(
    (
      await request("/api/admin/users/other/ban", {
        role: "admin",
        method: "PATCH",
        body: { isBanned: true },
      })
    ).status,
    200,
  );
  assert.equal(
    (await request("/api/account/me", { role: "other" })).status,
    403,
  );
  assert.equal(
    (await request("/api/account/overview", { role: "admin" })).data.data
      .orders,
    1,
  );
});
test("assistant responds from actual approved listings and platform FAQs only", async () => {
  const faq = await request("/api/assistant/chat", {
    method: "POST",
    body: { message: "How do I start selling?" },
  });
  assert.equal(faq.status, 200);
  assert.equal(faq.data.data.listings.length, 0);
  assert.match(faq.data.data.answer, /approval/i);
  const result = await request("/api/assistant/chat", {
    method: "POST",
    body: { message: "camera under 3000 in Dhaka" },
  });
  assert.equal(result.status, 200);
  assert.ok(result.data.data.listings.length > 0);
  assert.ok(result.data.data.listings.every((row) => row.price <= 3000));
});
test("empty seller application list, category CRUD and seller edit validation", async () => {
  await database
    .collection("sellerApplications")
    .updateMany({}, { $set: { status: "approved" } });
  assert.equal(
    (
      await request("/api/admin/seller-applications?status=pending", {
        role: "admin",
      })
    ).status,
    200,
  );
  const created = await request("/api/admin/categories", {
    role: "admin",
    method: "POST",
    body: {
      name: "Test category",
      description: "A private test category.",
      image: photo,
    },
  });
  assert.equal(created.status, 201);
  const id = created.data.data.id;
  assert.equal(
    (
      await request(`/api/admin/categories/${id}`, {
        role: "admin",
        method: "PATCH",
        body: { name: "Renamed category", isActive: false },
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await request(`/api/admin/categories/${id}`, {
        role: "admin",
        method: "DELETE",
      })
    ).status,
    200,
  );
  const listing = await database
    .collection("listings")
    .findOne({ status: "approved" });
  assert.equal(
    (
      await request(`/api/listings/${listing._id}`, {
        role: "seller",
        method: "PATCH",
        body: { categoryId: "bad-category" },
      })
    ).status,
    400,
  );
});
test("cancelled checkout releases reservation and rejects a late paid event", async () => {
  const listing = await database
    .collection("listings")
    .findOne({ status: "approved" });
  const checkout = await request("/api/orders/checkout", {
    role: "user",
    method: "POST",
    body: {
      listingId: String(listing._id),
      shippingAddress: "Dhaka test address",
    },
  });
  assert.equal(checkout.status, 201);
  const id = checkout.data.data.orderId;
  assert.equal(
    (
      await request(`/api/orders/${id}/status`, {
        role: "user",
        method: "PATCH",
        body: { status: "cancelled" },
      })
    ).status,
    200,
  );
  assert.equal(
    (await database.collection("listings").findOne({ _id: listing._id }))
      .reservedOrderId,
    undefined,
  );
  const payload = JSON.stringify({
    id: "evt_late",
    type: "checkout.session.completed",
    data: {
      object: {
        id: `cs_${id}`,
        metadata: { orderId: id },
        amount_total: listing.price * 100,
        currency: "bdt",
        payment_status: "paid",
      },
    },
  });
  const late = await request("/api/payments/webhook", {
    method: "POST",
    body: payload,
    headers: {
      "content-type": "application/json",
      "stripe-signature": Stripe.webhooks.generateTestHeaderString({
        payload,
        secret: "whsec_local_fixture",
      }),
    },
  });
  assert.equal(late.status, 409);
  assert.equal(
    (await database.collection("orders").findOne({ _id: new ObjectId(id) }))
      .paymentStatus,
    "unpaid",
  );
});
test("admin refund uses payment intent once and updates payment and order records", async () => {
  gateway.refunds.create = async () => ({
    id: "re_local_fixture",
    status: "succeeded",
  });
  assert.equal(
    (
      await request(`/api/admin/orders/${orderId}/refund`, {
        role: "admin",
        method: "POST",
      })
    ).status,
    200,
  );
  assert.equal(
    (await database.collection("payments").findOne({ orderId })).status,
    "refunded",
  );
  assert.equal(
    (
      await request(`/api/admin/orders/${orderId}/refund`, {
        role: "admin",
        method: "POST",
      })
    ).status,
    404,
  );
});

test("one-time administrator setup rejects missing token and locks after initialization", async () => {
  assert.equal(
    (await request("/api/setup/bootstrap", { method: "POST" })).status,
    403,
  );
  const init = await request("/api/setup/bootstrap", {
    method: "POST",
    headers: { "x-setup-token": "local_fixture_bootstrap_token_32_characters" },
  });
  assert.equal(init.status, 200);
  assert.equal(
    (
      await request("/api/setup/bootstrap", {
        method: "POST",
        headers: {
          "x-setup-token": "local_fixture_bootstrap_token_32_characters",
        },
      })
    ).status,
    409,
  );
});

test("SSL sandbox checkout callback validates remotely, rejects tampering, fulfills once", async () => {
  const { env } = await import("../dist/config/env.js");
  env.PAYMENT_PROVIDER = "sslcommerz-sandbox";
  env.SSL_STORE_ID = "testbox";
  env.SSL_STORE_PASSWORD = "qwerty";
  const originalFetch = globalThis.fetch;
  let refundCalls = 0;
  let refundStatus = "success";
  let validation = {
    status: "VALID",
    store_id: "testbox",
    tran_id: "",
    amount: "1000",
    currency: "BDT",
    bank_tran_id: "bank_ssl_fixture",
  };
  globalThis.fetch = async (url, options) => {
    if (String(url).startsWith("https://sandbox.sslcommerz.com/gwprocess"))
      return Response.json({
        status: "SUCCESS",
        sessionkey: "ssl_local_fixture",
        GatewayPageURL:
          "https://sandbox.sslcommerz.com/EasyCheckOut/local-fixture",
      });
    if (String(url).includes("merchantTransIDvalidationAPI.php")) {
      if (new URL(url).searchParams.has("bank_tran_id")) refundCalls++;
      return Response.json({
        APIConnect: "DONE",
        status: refundStatus,
        refund_ref_id: "refund_fixture",
      });
    }
    if (String(url).startsWith("https://sandbox.sslcommerz.com/validator"))
      return Response.json(validation);
    return originalFetch(url, options);
  };
  try {
    const listing = await database
      .collection("listings")
      .findOne({ status: "approved" });
    const checkout = await request("/api/orders/checkout", {
      role: "user",
      method: "POST",
      body: {
        listingId: String(listing._id),
        shippingAddress: "Sandbox test address",
      },
    });
    assert.equal(checkout.status, 201);
    const id = checkout.data.data.orderId;
    const order = await database
      .collection("orders")
      .findOne({ _id: new ObjectId(id) });
    validation.tran_id = id;
    validation.amount = String(order.amount);
    const retry = await request("/api/orders/checkout", {
      role: "user",
      method: "POST",
      body: {
        listingId: String(listing._id),
        shippingAddress: "Sandbox test address",
      },
    });
    assert.equal(retry.data.data.orderId, id);
    assert.equal(
      (
        await request(`/api/payments/ssl/ipn?order_id=${id}&state=wrong`, {
          method: "POST",
          body: { val_id: "val_fixture" },
        })
      ).status,
      403,
    );
    validation.status = "INVALID";
    assert.equal(
      (
        await request(
          `/api/payments/ssl/ipn?order_id=${id}&state=${order.callbackToken}`,
          { method: "POST", body: { val_id: "val_fixture" } },
        )
      ).status,
      409,
    );
    validation.status = "VALID";
    validation.amount = "1";
    assert.equal(
      (
        await request(
          `/api/payments/ssl/ipn?order_id=${id}&state=${order.callbackToken}`,
          { method: "POST", body: { val_id: "val_fixture" } },
        )
      ).status,
      409,
    );
    validation.amount = String(order.amount);
    assert.equal(
      (
        await request(
          `/api/payments/ssl/ipn?order_id=${id}&state=${order.callbackToken}`,
          { method: "POST", body: { val_id: "val_fixture" } },
        )
      ).status,
      200,
    );
    assert.equal(
      (
        await request(
          `/api/payments/ssl/ipn?order_id=${id}&state=${order.callbackToken}`,
          { method: "POST", body: { val_id: "val_fixture" } },
        )
      ).status,
      200,
    );
    assert.equal(
      (await database.collection("payments").findOne({ orderId: id })).status,
      "paid",
    );
    assert.equal(
      (await database.collection("orders").findOne({ _id: new ObjectId(id) }))
        .paymentStatus,
      "paid",
    );
    assert.equal(
      (
        await request(`/api/admin/orders/${id}/refund`, {
          role: "admin",
          method: "POST",
        })
      ).status,
      200,
    );
    assert.equal(
      (await database.collection("orders").findOne({ _id: new ObjectId(id) }))
        .paymentStatus,
      "paid",
    );
    refundStatus = "refunded";
    assert.equal(
      (
        await request(`/api/admin/orders/${id}/refund`, {
          role: "admin",
          method: "POST",
        })
      ).status,
      200,
    );
    assert.equal(refundCalls, 1);
    assert.equal(
      (await database.collection("orders").findOne({ _id: new ObjectId(id) }))
        .paymentStatus,
      "refunded",
    );
  } finally {
    globalThis.fetch = originalFetch;
    env.PAYMENT_PROVIDER = "stripe";
  }
});

test("sandbox network failure gives 502 and releases the listing reservation", async () => {
  const { env } = await import("../dist/config/env.js");
  env.PAYMENT_PROVIDER = "sslcommerz-sandbox";
  env.SSL_STORE_ID = "testbox";
  env.SSL_STORE_PASSWORD = "qwerty";
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (url, options) =>
    String(url).startsWith("https://sandbox.sslcommerz.com/gwprocess")
      ? Promise.reject(
          new TypeError("fetch failed", {
            cause: { code: "UND_ERR_CONNECT_TIMEOUT" },
          }),
        )
      : originalFetch(url, options);
  try {
    const listing = await database
      .collection("listings")
      .findOne({ status: "approved" });
    const result = await request("/api/orders/checkout", {
      role: "user",
      method: "POST",
      body: {
        listingId: String(listing._id),
        shippingAddress: "Temporary QA test address",
      },
    });
    assert.equal(result.status, 502);
    assert.match(result.data.message, /gateway connection failed/);
    assert.equal(
      (await database.collection("listings").findOne({ _id: listing._id }))
        .reservedOrderId,
      undefined,
    );
    const order = await database
      .collection("orders")
      .findOne({ listingId: String(listing._id) }, { sort: { createdAt: -1 } });
    assert.equal(order.status, "cancelled");
    assert.equal(order.paymentStatus, "unpaid");
  } finally {
    globalThis.fetch = originalFetch;
    env.PAYMENT_PROVIDER = "stripe";
  }
});

test("wishlist price drops create an in-app alert and lifecycle email", async () => {
  const priceDropListingId = new ObjectId();
  await database.collection("listings").insertOne({
    _id: priceDropListingId,
    ...draft,
    sellerId: "seller",
    price: 5000,
    status: "approved",
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  await database.collection("users").updateOne(
    { id: "user" },
    { $addToSet: { wishlist: priceDropListingId.toString() } },
  );
  const result = await request(`/api/listings/${priceDropListingId}`, {
    role: "seller",
    method: "PATCH",
    body: { price: 4200 },
  });
  assert.equal(result.status, 200);
  assert.equal(
    await database.collection("notifications").countDocuments({
      userId: "user",
      type: "price-drop",
      referenceId: priceDropListingId.toString(),
    }),
    1,
  );
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (
      await database.collection("emailDeliveries").countDocuments({
        to: "user@test.invalid",
        subject: `Price drop: ${draft.title}`,
      })
    )
      break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(
    await database.collection("emailDeliveries").countDocuments({
      to: "user@test.invalid",
      subject: `Price drop: ${draft.title}`,
    }),
    1,
  );
});

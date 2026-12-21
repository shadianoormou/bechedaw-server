import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
const require = createRequire(new URL("../package.json", import.meta.url));
const { MongoClient } = require("mongodb");
const config = { uri: process.env.QA_MONGODB_URI, db: process.env.QA_DATABASE };
if (!config.uri || !config.db?.endsWith("_qa"))
  throw new Error(
    "Provide QA_MONGODB_URI and a QA_DATABASE ending in _qa. Use only a disposable test database.",
  );
const mongo = await new MongoClient(config.uri).connect();
const db = mongo.db(config.db);
const site = process.env.QA_SITE_URL ?? "http://localhost:3000";
let passed = [];
let cookies = {};
const runId = Date.now();
const emailFor = (role) => `${role}${runId}@bechedaw.test`;
async function call(path, body, cookie) {
  const r = await fetch(site + path, {
    method: body ? "POST" : "GET",
    headers: {
      "content-type": "application/json",
      origin: site,
      ...(cookie ? { cookie } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return {
    status: r.status,
    body: await r.json().catch(() => ({})),
    cookie: r.headers
      .getSetCookie()
      .map((v) => v.split(";")[0])
      .join("; "),
  };
}
const weak = await call("/api/auth/sign-up/email", {
  name: "Weak test",
  email: "weak@bechedaw.test",
  password: "lowercase",
});
assert.equal(weak.status, 400);
passed.push("Backend rejects password missing uppercase");
for (const role of ["user", "seller", "admin"]) {
  const result = await call("/api/auth/sign-up/email", {
    name: `QA ${role}`,
    email: emailFor(role),
    password: "BechedawQa2026",
    registrationIntent: role === "seller" ? "sell" : "buy",
    businessName: role === "seller" ? "QA community shop" : "",
    businessDescription:
      role === "seller"
        ? "Thoughtful pre-loved finds from our local community."
        : "",
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.ok(result.cookie);
  cookies[role] = result.cookie;
  if (role === "seller") {
    const user = await db
      .collection("users")
      .findOne({ email: emailFor("seller") });
    assert.equal(user.role, "seller");
    assert.equal(user.sellerStatus, "pending");
    assert.equal(
      await db.collection("sellerApplications").countDocuments({
        status: "pending",
        userId: user.id ?? String(user._id),
      }),
      1,
    );
  }
  passed.push(`Actual Better Auth ${role} signup and session cookie`);
}
await db
  .collection("users")
  .updateOne({ email: emailFor("admin") }, { $set: { role: "admin" } });
await db
  .collection("users")
  .updateOne(
    { email: emailFor("seller") },
    { $set: { sellerStatus: "approved" } },
  );
for (const role of ["user", "seller", "admin"]) {
  const login = await call("/api/auth/sign-in/email", {
    email: emailFor(role),
    password: "BechedawQa2026",
  });
  assert.equal(login.status, 200);
  cookies[role] = login.cookie;
  const session = await call("/api/auth/get-session", undefined, login.cookie);
  assert.equal(session.body.user.email, emailFor(role));
  const token = await call("/api/auth/token", undefined, login.cookie);
  assert.equal(token.status, 200, JSON.stringify(token.body));
  const me = await fetch(
    (process.env.QA_API_URL ?? "http://localhost:4000") + "/api/account/me",
    {
      headers: { authorization: `Bearer ${token.body.token}` },
    },
  );
  const payload = await me.json();
  assert.equal(me.status, 200, JSON.stringify(payload));
  assert.equal(payload.data.role, role);
  const page = await fetch(`${site}/dashboard/${role}`, {
    headers: { cookie: login.cookie },
    redirect: "manual",
  });
  assert.equal(page.status, 200);
  passed.push(
    `${role} login, session recovery, JWT interoperability, private route refresh`,
  );
}
const duplicate = await call("/api/auth/sign-up/email", {
  name: "Duplicate",
  email: emailFor("user"),
  password: "BechedawQa2026",
});
assert.ok(duplicate.status >= 400);
passed.push("Duplicate email rejected");
const badLogin = await call("/api/auth/sign-in/email", {
  email: emailFor("user"),
  password: "Incorrect2026",
});
assert.ok(badLogin.status >= 400);
passed.push("Incorrect password rejected");
const unauth = await fetch(`${site}/dashboard/admin`, { redirect: "manual" });
assert.ok(
  unauth.status === 307 ||
    (unauth.status === 200 && (await unauth.text()).includes("NEXT_REDIRECT")),
);
passed.push("Private route redirects anonymous request");
console.log(JSON.stringify({ passed }, null, 2));
await mongo.close();

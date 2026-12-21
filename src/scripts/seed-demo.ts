import "dotenv/config";
import { MongoClient } from "mongodb";

const site = process.env.SEED_SITE_URL ?? "http://localhost:3000";
const password = process.env.DEMO_ACCOUNT_PASSWORD;
if (
  !password ||
  password.length < 12 ||
  !/[A-Z]/.test(password) ||
  !/[a-z]/.test(password)
)
  throw new Error(
    "Set DEMO_ACCOUNT_PASSWORD to a 12+ character password. This script creates demonstration accounts and listings.",
  );
if (!process.env.MONGODB_URI)
  throw new Error("Set MONGODB_URI for the intended demo database.");
const client = await new MongoClient(process.env.MONGODB_URI).connect();
const database = client.db(process.env.MONGODB_DB ?? "bechedaw");
try {
  const accounts: Record<string, string> = {};
  for (const role of ["admin", "user", "seller"]) {
    const email = `${role}@bechedaw.demo`;
    const response = await fetch(`${site}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: site },
      body: JSON.stringify({ name: `Demo ${role}`, email, password }),
    });
    if (!response.ok) {
      const login = await fetch(`${site}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: site },
        body: JSON.stringify({ email, password }),
      });
      if (!login.ok)
        throw new Error(
          `Cannot authenticate existing demo ${role}. No account was overwritten.`,
        );
    }
    const account = await database.collection("users").findOne({ email });
    if (!account)
      throw new Error("Auth and API must use the same MongoDB database.");
    accounts[role] = String(account.id ?? account._id);
    await database
      .collection("users")
      .updateOne(
        { _id: account._id },
        {
          $set: {
            role,
            sellerStatus: role === "seller" ? "approved" : "none",
            isBanned: false,
            isDemo: true,
            ...(role === "seller"
              ? {
                  businessName: "Second Story Studio",
                  businessDescription:
                    "Demonstration shop for testing the Bechedaw assignment.",
                }
              : {}),
          },
        },
      );
  }
  const categories = [
    ["Electronics", "photo-1498049794561-7780e7231661"],
    ["Furniture", "photo-1555041469-a586c61ea9bc"],
    ["Vehicles", "photo-1503376780353-7e6692767b70"],
    ["Books", "photo-1507842217343-583bb7270b66"],
    ["Fashion", "photo-1483985988355-763728e1935b"],
    ["Home Appliances", "photo-1556911220-bff31c812dba"],
  ];
  const categoryIds: Record<string, string> = {};
  for (const [name, photo] of categories) {
    const row = await database
      .collection("categories")
      .findOneAndUpdate(
        { name },
        {
          $setOnInsert: {
            name,
            description: `Thoughtful pre-loved ${name!.toLowerCase()} for your next chapter.`,
            image: `https://images.unsplash.com/${photo}?auto=format&fit=crop&w=1000&q=85`,
            isActive: true,
            createdAt: new Date(),
          },
        },
        { upsert: true, returnDocument: "after" },
      );
    categoryIds[name!] = String(row!._id);
  }
  const products: [string, string, number, string][] = [
    [
      "Fujifilm camera with lens",
      "Electronics",
      28000,
      "photo-1516035069371-29a1b244cc32",
    ],
    [
      "Pair of accent chairs",
      "Furniture",
      18500,
      "photo-1503602642458-232111445657",
    ],
    [
      "iPhone 13 128 GB",
      "Electronics",
      29500,
      "photo-1592750475338-74b7b21085ab",
    ],
    [
      "Ceramic table lamp",
      "Furniture",
      7200,
      "photo-1507473885765-e6ed057f782c",
    ],
    [
      "Weekend reading collection",
      "Books",
      1500,
      "photo-1507842217343-583bb7270b66",
    ],
    [
      "Solid wood lounge sofa",
      "Furniture",
      22000,
      "photo-1555041469-a586c61ea9bc",
    ],
    [
      "Pre-loved everyday bag",
      "Fashion",
      2300,
      "photo-1483985988355-763728e1935b",
    ],
    [
      "Compact kitchen appliance",
      "Home Appliances",
      8000,
      "photo-1556911220-bff31c812dba",
    ],
  ];
  for (let index = 0; index < 24; index++) {
    const [title, category, price, photo] = products[index % products.length]!;
    const now = new Date();
    await database
      .collection("listings")
      .updateOne(
        { demoKey: `showcase-${index}`, sellerId: accounts.seller },
        {
          $setOnInsert: {
            title:
              index < 8
                ? title
                : `${title} · Collection ${Math.floor(index / 8) + 1}`,
            description:
              "Demonstration listing for the Bechedaw assignment. Carefully used, with clear photos and original accessories where applicable. This is sample inventory for testing with sandbox payments only.",
            images: [
              `https://images.unsplash.com/${photo}?auto=format&fit=crop&w=1200&q=85`,
            ],
            price: price + Math.floor(index / 8) * 100,
            categoryId: categoryIds[category],
            categoryName: category,
            condition: index % 3 === 0 ? "like-new" : "used",
            location:
              index % 3 === 0
                ? "Banani, Dhaka"
                : index % 3 === 1
                  ? "Dhanmondi, Dhaka"
                  : "Uttara, Dhaka",
            status: "approved",
            isFeatured: index < 4,
            views: index * 7,
            isDemo: true,
            createdAt: now,
            updatedAt: now,
          },
        },
        { upsert: true },
      );
  }
  console.log(
    "Seeded 3 demo accounts, 6 categories and 24 demo listings. Emails: admin@bechedaw.demo, user@bechedaw.demo, seller@bechedaw.demo. Password is the configured DEMO_ACCOUNT_PASSWORD.",
  );
} finally {
  await client.close();
}

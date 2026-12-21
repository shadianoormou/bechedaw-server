import "../config/env.js";
import { MongoClient } from "mongodb";
import { env } from "../config/env.js";

const categories = [
  {
    name: "Electronics",
    description: "Phones, computers, cameras, and everyday tech.",
    image:
      "https://images.unsplash.com/photo-1498049794561-7780e7231661?auto=format&fit=crop&w=900&q=85",
  },
  {
    name: "Furniture",
    description: "Useful pieces for homes, offices, and studios.",
    image:
      "https://images.unsplash.com/photo-1555041469-a586c61ea9bc?auto=format&fit=crop&w=900&q=85",
  },
  {
    name: "Vehicles",
    description: "Cars, bikes, and commuter essentials.",
    image:
      "https://images.unsplash.com/photo-1503376780353-7e6692767b70?auto=format&fit=crop&w=900&q=85",
  },
  {
    name: "Books",
    description: "Stories, learning, and collected editions.",
    image:
      "https://images.unsplash.com/photo-1507842217343-583bb7270b66?auto=format&fit=crop&w=900&q=85",
  },
  {
    name: "Fashion",
    description: "Clothing, bags, shoes, and personal style.",
    image:
      "https://images.unsplash.com/photo-1483985988355-763728e1935b?auto=format&fit=crop&w=900&q=85",
  },
  {
    name: "Home Appliances",
    description: "Practical appliances ready for a second home.",
    image:
      "https://images.unsplash.com/photo-1556911220-bff31c812dba?auto=format&fit=crop&w=900&q=85",
  },
];

const client = new MongoClient(env.MONGODB_URI);
try {
  await client.connect();
  const collection = client.db(env.MONGODB_DB).collection("categories");
  for (const category of categories)
    await collection.updateOne(
      { name: category.name },
      { $setOnInsert: { ...category, isActive: true, createdAt: new Date() } },
      { upsert: true },
    );
  console.log(`Seeded ${categories.length} marketplace categories.`);
} finally {
  await client.close();
}

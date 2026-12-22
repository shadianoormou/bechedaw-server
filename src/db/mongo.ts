import { MongoClient, type Db } from "mongodb";
import { env } from "../config/env.js";

let client: MongoClient | undefined;
let database: Db | undefined;
let connecting: Promise<Db> | undefined;

export async function connectDatabase(): Promise<Db> {
  if (database) return database;
  if (!connecting)
    connecting = (async () => {
      client = new MongoClient(env.MONGODB_URI, {
        serverSelectionTimeoutMS: 8_000,
        maxPoolSize: 5,
        maxIdleTimeMS: 30000,
      });
      await client.connect();
      const connected = client.db(env.MONGODB_DB);
      await createIndexes(connected);
      database = connected;
      return connected;
    })().catch((error) => {
      connecting = undefined;
      throw error;
    });
  return connecting;
}

export function db(): Db {
  if (!database) throw new Error("Database has not connected yet");
  return database;
}

export async function closeDatabase(): Promise<void> {
  await client?.close();
  client = undefined;
  database = undefined;
  connecting = undefined;
}

async function createIndexes(database: Db): Promise<void> {
  await Promise.all([
    database.collection("messages").createIndex({ senderId: 1, recipientId: 1, createdAt: -1 }),
    database.collection("messages").createIndex({ recipientId: 1, readAt: 1, createdAt: -1 }),
    database
      .collection("users")
      .createIndex({ email: 1 }, { unique: true, name: "users_email_uidx" }),
    database
      .collection("categories")
      .createIndex({ name: 1 }, { unique: true }),
    database
      .collection("listings")
      .createIndex({ status: 1, categoryId: 1, price: 1, createdAt: -1 }),
    database
      .collection("listings")
      .createIndex({ title: "text", description: "text", location: "text" }),
    database.collection("orders").createIndex({ buyerId: 1, createdAt: -1 }),
    database.collection("orders").createIndex({ sellerId: 1, createdAt: -1 }),
    database
      .collection("payments")
      .createIndex({ transactionId: 1 }, { unique: true }),
    database
      .collection("payments")
      .createIndex({ orderId: 1 }, { unique: true }),
    database
      .collection("reviews")
      .createIndex({ orderId: 1 }, { unique: true }),
    database
      .collection("sellerApplications")
      .createIndex({ userId: 1, status: 1 }),
    database
      .collection("notifications")
      .createIndex({ userId: 1, createdAt: -1 }),
  ]);
}

export function mongoClient() {
  if (!client) throw new Error("Database is not connected");
  return client;
}

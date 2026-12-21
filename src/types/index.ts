import type { ObjectId } from "mongodb";

export type Role = "admin" | "user" | "seller";
export type SellerStatus = "pending" | "approved" | "rejected" | "none";
export type ListingCondition = "new" | "like-new" | "used" | "refurbished";
export type ListingStatus =
  "pending" | "approved" | "rejected" | "sold" | "active";
export type OrderStatus =
  "pending" | "confirmed" | "shipped" | "delivered" | "cancelled" | "refunded";
export type PaymentStatus = "pending" | "paid" | "failed" | "refunded";

export interface AppUser {
  _id?: ObjectId;
  id?: string;
  name: string;
  email: string;
  image?: string | null;
  role: Role;
  sellerStatus: SellerStatus;
  isBanned: boolean;
  businessName?: string;
  businessDescription?: string;
  phone?: string;
  address?: string;
}

export interface ListingRecord {
  _id: ObjectId;
  title: string;
  description: string;
  images: string[];
  price: number;
  categoryId: string;
  categoryName?: string;
  condition: ListingCondition;
  location: string;
  sellerId: string;
  status: ListingStatus;
  isFeatured: boolean;
  views: number;
  createdAt: Date;
  updatedAt: Date;
  deletedAt?: Date;
}

declare global {
  namespace Express {
    interface Request {
      authUser?: AppUser;
      authToken?: string;
    }
  }
}

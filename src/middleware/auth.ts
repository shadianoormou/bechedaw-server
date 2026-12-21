import type { NextFunction, Request, Response } from "express";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { ObjectId } from "mongodb";
import { env } from "../config/env.js";
import { db } from "../db/mongo.js";
import type { AppUser, Role } from "../types/index.js";
import { HttpError } from "../utils/http.js";

const jwks = createRemoteJWKSet(new URL(env.AUTH_JWKS_URL));

export async function authenticate(
  req: Request,
  _res: Response,
  next: NextFunction,
) {
  try {
    const header = req.header("authorization");
    const token = header?.startsWith("Bearer ") ? header.slice(7).trim() : "";
    if (!token) throw new HttpError(401, "Sign in to continue.");

    const { payload } = await jwtVerify(token, jwks, {
      issuer: env.AUTH_ISSUER,
      audience: env.AUTH_ISSUER,
    });
    if (!payload.sub) throw new HttpError(401, "Your session is invalid.");
    const idMatches: Record<string, unknown>[] = [
      { id: payload.sub },
      { _id: payload.sub },
    ];
    if (ObjectId.isValid(payload.sub))
      idMatches.push({ _id: new ObjectId(payload.sub) });
    const user = await db()
      .collection<AppUser>("users")
      .findOne({ $or: idMatches });
    if (!user) throw new HttpError(401, "Your account could not be found.");
    if (user.isBanned)
      throw new HttpError(403, "This account has been suspended.");
    req.authUser = user;
    req.authToken = token;
    next();
  } catch (error) {
    next(
      error instanceof HttpError
        ? error
        : new HttpError(401, "Your session is invalid or expired."),
    );
  }
}

export function allowRoles(...roles: Role[]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.authUser) return next(new HttpError(401, "Sign in to continue."));
    if (!roles.includes(req.authUser.role))
      return next(new HttpError(403, "You do not have access to this area."));
    if (
      req.authUser.role === "seller" &&
      roles.length === 1 &&
      roles[0] === "seller" &&
      req.authUser.sellerStatus !== "approved"
    ) {
      return next(
        new HttpError(403, "Your seller application must be approved first."),
      );
    }
    next();
  };
}

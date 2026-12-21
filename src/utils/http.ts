import type { NextFunction, Request, Response } from "express";
import type { ZodType } from "zod";
import { ObjectId } from "mongodb";

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
    public details?: unknown,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export function asyncRoute(
  handler: (
    req: Request,
    res: Response,
    next: NextFunction,
  ) => Promise<unknown>,
) {
  return (req: Request, res: Response, next: NextFunction) => {
    void handler(req, res, next).catch(next);
  };
}

export function parseBody<T>(schema: ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success)
    throw new HttpError(
      400,
      "Please check the submitted fields.",
      result.error.flatten(),
    );
  return result.data;
}

export function objectId(value: string, label = "id") {
  if (!ObjectId.isValid(value)) throw new HttpError(400, `Invalid ${label}.`);
  return new ObjectId(value);
}

export function routeParam(req: Request, name: string) {
  const value = req.params[name];
  if (typeof value !== "string" || !value)
    throw new HttpError(400, `Invalid ${name}.`);
  return value;
}

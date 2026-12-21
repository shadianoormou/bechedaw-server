import type { ErrorRequestHandler, RequestHandler } from "express";
import { ZodError } from "zod";
import { HttpError } from "../utils/http.js";

export const notFound: RequestHandler = (req, _res, next) => {
  next(new HttpError(404, `Route ${req.method} ${req.path} was not found.`));
};

export const errorHandler: ErrorRequestHandler = (error, _req, res, _next) => {
  const status =
    error instanceof HttpError
      ? error.status
      : error instanceof ZodError
        ? 400
        : error?.code === 11000
          ? 409
          : error?.type === "entity.parse.failed"
            ? 400
            : 500;
  const message =
    error instanceof HttpError
      ? error.message
      : error instanceof ZodError
        ? "Please check the submitted filters or fields."
        : error?.code === 11000
          ? "This record already exists."
          : "Something went wrong. Please try again.";
  if (status >= 500) console.error(error);
  res
    .status(status)
    .json({
      success: false,
      message,
      ...(error instanceof HttpError && error.details
        ? { details: error.details }
        : {}),
    });
};

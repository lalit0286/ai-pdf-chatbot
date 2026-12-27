import { isDatabaseUnavailable } from "@pdf-chat/database";
import type { ApiErrorResponse } from "@pdf-chat/shared";
import type { ErrorRequestHandler, RequestHandler } from "express";
import { ZodError } from "zod";
import { AppError } from "../utils/app-error";

/** Translates anything thrown in a route into an AppError. */
function toAppError(error: unknown): AppError {
  if (error instanceof AppError) return error;

  if (error instanceof ZodError) {
    return new AppError(
      "VALIDATION_ERROR",
      "The request is invalid.",
      error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })),
    );
  }

  // Express and body-parser attach a 4xx `status` to errors the client caused.
  if (error instanceof Error && "status" in error) {
    if (error.status === 413) {
      return new AppError("PAYLOAD_TOO_LARGE", "The request body is too large.");
    }
    if (typeof error.status === "number" && error.status >= 400 && error.status < 500) {
      return new AppError("BAD_REQUEST", "The request could not be parsed.");
    }
  }

  // The database is down or refuses us: not a bug in the request, and it
  // may work again in a moment, so 503 rather than 500.
  if (isDatabaseUnavailable(error)) return databaseUnavailable();

  return new AppError("INTERNAL_ERROR", "Something went wrong on our side.");
}

const databaseUnavailable = () =>
  new AppError(
    "SERVICE_UNAVAILABLE",
    "The service is temporarily unavailable. Please try again in a moment.",
  );

/** How long a client should wait before trying again after a 503, in seconds. */
const RETRY_AFTER_SECONDS = 5;

/**
 * Prisma error messages can quote the query's arguments, which may include a
 * password hash or token hash. Log only their type and code.
 */
function loggable(error: unknown): unknown {
  if (error instanceof Error && error.name.startsWith("PrismaClient")) {
    const code = "code" in error && typeof error.code === "string" ? error.code : undefined;
    return { type: error.name, code };
  }
  return error;
}

export const notFoundHandler: RequestHandler = (req, _res, next) => {
  next(new AppError("NOT_FOUND", `No route for ${req.method} ${req.path}`));
};

/**
 * The only place that writes error responses. Express 5 forwards rejected
 * promises here, so async route handlers need no try/catch.
 */
export const errorHandler: ErrorRequestHandler = (error: unknown, req, res, next) => {
  const appError = toAppError(error);

  // Log the original: the client only sees a generic message for 5xx.
  if (appError.status >= 500) req.log.error({ err: loggable(error) }, "unhandled error");

  // Too late to send JSON (for example mid-stream), so let Express drop the socket.
  if (res.headersSent) {
    next(error);
    return;
  }

  if (appError.status === 503) res.set("Retry-After", String(RETRY_AFTER_SECONDS));
  const body: ApiErrorResponse = {
    error: {
      code: appError.code,
      message: appError.message,
      // Always a string: see genReqId in request-logger.ts.
      requestId: req.id as string,
      ...(appError.details && { details: appError.details }),
    },
  };
  res.status(appError.status).json(body);
};

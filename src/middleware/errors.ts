import type { NextFunction, Request, Response } from "express";
import { logger } from "../logger";

export class AppError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction): void {
  if (err instanceof AppError) {
    res.status(err.status).json({ error: err.message, code: err.code });
    return;
  }

  // body-parser errors such as bad JSON or a body that is too large
  const status = (err as { status?: unknown }).status;
  if ((err as { expose?: unknown }).expose === true && typeof status === "number" && status >= 400 && status < 500) {
    res.status(status).json({ error: status === 413 ? "Request is too large" : "Bad request" });
    return;
  }

  const e = err as { name?: unknown; code?: unknown };
  logger.error("unhandled_error", { name: e.name, code: e.code, path: req.path, userId: req.userId, ip: req.ip });
  res.status(500).json({ error: "Something went wrong. Please try again." });
}

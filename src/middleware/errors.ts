import type { NextFunction, Request, Response } from "express";
import multer from "multer";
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

const CLIENT_MESSAGES: Record<number, string> = {
  400: "Bad request",
  404: "Not found",
  413: "Request is too large",
  415: "Unsupported request body",
};

export function errorHandler(err: unknown, req: Request, res: Response, next: NextFunction): void {
  if (res.headersSent) {
    next(err);
    return;
  }

  if (err instanceof AppError) {
    res.status(err.status).json({ error: err.message, code: err.code });
    return;
  }

  if (err instanceof multer.MulterError) {
    if (err.code === "LIMIT_FILE_SIZE") {
      res.status(413).json({ error: "The file is larger than 10 MB", code: "FILE_TOO_LARGE" });
      return;
    }
    res.status(400).json({ error: "Please send exactly one file in the field named file", code: "BAD_UPLOAD" });
    return;
  }

  // body-parser, bad URL encoding and similar client errors carry their own 4xx status
  const e = (err ?? {}) as { status?: unknown; statusCode?: unknown; name?: unknown; code?: unknown };
  const status = typeof e.status === "number" ? e.status : typeof e.statusCode === "number" ? e.statusCode : 0;
  if (status >= 400 && status < 500) {
    res.status(status).json({ error: CLIENT_MESSAGES[status] ?? "Bad request" });
    return;
  }

  logger.error("unhandled_error", { name: e.name, code: e.code, path: req.path, userId: req.userId, ip: req.ip });
  res.status(500).json({ error: "Something went wrong. Please try again." });
}

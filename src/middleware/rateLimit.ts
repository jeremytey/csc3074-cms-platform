import type { Request, Response } from "express";
import { rateLimit } from "express-rate-limit";
import { logger } from "../logger";

export const RATE_WINDOW_MS = 15 * 60 * 1000;
export const AUTH_LIMIT = 10;
export const API_LIMIT = 300;

// memory store, so each EC2 instance counts on its own (a known limit, see the report)
function limiter(name: string, limit: number) {
  return rateLimit({
    windowMs: RATE_WINDOW_MS,
    limit,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    // this check prints a stack trace outside the JSON logs; production refuses to start with an empty TRUST_PROXY
    validate: { xForwardedForHeader: false },
    handler: (req: Request, res: Response) => {
      logger.warn("rate_limited", { limiter: name, ip: req.ip, path: req.baseUrl + req.path, status: 429 });
      res.status(429).json({ error: "Too many requests. Please wait a few minutes and try again.", code: "RATE_LIMITED" });
    },
  });
}

export function createRateLimiters() {
  return { auth: limiter("auth", AUTH_LIMIT), api: limiter("api", API_LIMIT) };
}

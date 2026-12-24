import type { NextFunction, Request, Response } from "express";
import type { Config } from "../config";
import { logger } from "../logger";

const UNCHECKED_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const BLOCKED = "This request was blocked because it did not come from this site.";

export function originCheck(config: Config) {
  const allowed = new Set(config.allowedOrigins);

  return (req: Request, res: Response, next: NextFunction): void => {
    if (UNCHECKED_METHODS.has(req.method)) {
      next();
      return;
    }

    const origin = req.get("origin");
    if (origin === undefined) {
      // a browser always sends Origin on POST and DELETE, so only local tools are let through
      if (config.allowMissingOrigin) {
        next();
        return;
      }
      logger.warn("origin_rejected", { reason: "missing", method: req.method, path: req.baseUrl + req.path, ip: req.ip, status: 403 });
      res.status(403).json({ error: BLOCKED, code: "ORIGIN_MISSING" });
      return;
    }

    // exact match only: scheme, host and port must all be the same
    if (!allowed.has(origin)) {
      logger.warn("origin_rejected", {
        reason: "not_allowed",
        origin: origin.slice(0, 200),
        method: req.method,
        path: req.baseUrl + req.path,
        ip: req.ip,
        status: 403,
      });
      res.status(403).json({ error: BLOCKED, code: "ORIGIN_NOT_ALLOWED" });
      return;
    }
    next();
  };
}

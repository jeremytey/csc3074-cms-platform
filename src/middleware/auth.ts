import type { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import type { Config } from "../config";

export const AUTH_COOKIE = "token";

declare global {
  namespace Express {
    interface Request {
      userId?: string;
    }
  }
}

export function requireAuth(config: Config) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const token: unknown = req.cookies?.[AUTH_COOKIE];
    if (typeof token !== "string" || token === "") {
      res.status(401).json({ error: "Please log in" });
      return;
    }

    try {
      // pin the algorithm so a token signed another way is never accepted
      const payload = jwt.verify(token, config.jwtSecret, { algorithms: ["HS256"] });
      if (typeof payload === "string" || typeof payload.sub !== "string") {
        res.status(401).json({ error: "Please log in" });
        return;
      }
      req.userId = payload.sub;
      next();
    } catch {
      res.status(401).json({ error: "Please log in" });
    }
  };
}

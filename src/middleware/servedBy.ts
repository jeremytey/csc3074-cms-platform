import { createHash } from "node:crypto";
import os from "node:os";
import type { NextFunction, Request, Response } from "express";

// a short hash, so the real hostname is not shown to the public
const servedById = createHash("sha256").update(os.hostname()).digest("hex").slice(0, 8);

export function servedBy(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader("X-Served-By", servedById);
  next();
}

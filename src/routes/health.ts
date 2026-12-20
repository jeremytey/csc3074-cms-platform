import { Router } from "express";

// Used by the load balancer. Must stay cheap: no database call, no S3 call.
export const healthRouter = Router();

healthRouter.get("/health", (_req, res) => {
  res.status(200).json({ status: "ok" });
});

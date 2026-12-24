import { Router } from "express";
import type { Request } from "express";
import { Prisma } from "@prisma/client";
import { prisma } from "../db";
import { logger } from "../logger";
import { AppError } from "../middleware/errors";
import { getAccess, isUuid } from "../services/access";

async function requireOwner(req: Request): Promise<string> {
  const fileId = String(req.params.id);
  if ((await getAccess(req.userId!, fileId)) !== "owner") throw new AppError(404, "NOT_FOUND", "File not found");
  return fileId;
}

export function sharesRouter(): Router {
  const router = Router();

  router.get("/:id/shares", async (req, res, next) => {
    try {
      const fileId = await requireOwner(req);
      const shares = await prisma.fileShare.findMany({
        where: { fileId },
        orderBy: { createdAt: "asc" },
        include: { sharedWithUser: { select: { id: true, email: true } } },
      });
      res.json({
        shares: shares.map((s) => ({ userId: s.sharedWithUser.id, email: s.sharedWithUser.email, sharedAt: s.createdAt })),
      });
    } catch (err) {
      next(err);
    }
  });

  router.post("/:id/shares", async (req, res, next) => {
    try {
      const fileId = await requireOwner(req);
      const raw: unknown = req.body?.email;
      const email = typeof raw === "string" ? raw.trim().toLowerCase() : "";
      if (email === "") throw new AppError(400, "EMAIL_REQUIRED", "Please enter the email of the person to share with");

      const target = await prisma.user.findUnique({ where: { email }, select: { id: true, email: true } });
      if (!target) throw new AppError(404, "USER_NOT_FOUND", "No registered user has that email");
      if (target.id === req.userId) throw new AppError(400, "SELF_SHARE", "You cannot share a file with yourself");

      try {
        await prisma.fileShare.create({ data: { fileId, sharedWithUserId: target.id } });
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
          throw new AppError(409, "ALREADY_SHARED", "This file is already shared with that user");
        }
        // the file was deleted after the owner check
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2003") {
          throw new AppError(404, "NOT_FOUND", "File not found");
        }
        throw err;
      }

      logger.info("share", { userId: req.userId, fileId, sharedWithUserId: target.id, ip: req.ip, status: 201 });
      res.status(201).json({ userId: target.id, email: target.email });
    } catch (err) {
      next(err);
    }
  });

  router.delete("/:id/shares/:userId", async (req, res, next) => {
    try {
      const fileId = await requireOwner(req);
      const sharedWithUserId = req.params.userId;
      const removed = isUuid(sharedWithUserId)
        ? await prisma.fileShare.deleteMany({ where: { fileId, sharedWithUserId } })
        : { count: 0 };
      if (removed.count === 0) throw new AppError(404, "NOT_SHARED", "This file is not shared with that user");

      logger.info("unshare", { userId: req.userId, fileId, sharedWithUserId, ip: req.ip, status: 200 });
      res.status(200).json({ removed: true });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

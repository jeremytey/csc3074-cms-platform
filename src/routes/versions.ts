import { Router } from "express";
import type { NextFunction, Request, Response } from "express";
import { rm } from "node:fs/promises";
import { logger } from "../logger";
import { AppError } from "../middleware/errors";
import { uploadFile } from "../middleware/upload";
import type { Storage } from "../s3";
import { getAccess } from "../services/access";
import { cleanFileName } from "../services/files";
import { allowedType, hasSignature } from "../services/fileSignature";
import { listVersions, uploadNewVersion } from "../services/versions";

// checked before Multer runs, so nobody else can make the server store a temp file for this route
async function ownerOnly(req: Request, _res: Response, next: NextFunction): Promise<void> {
  try {
    if ((await getAccess(req.userId!, String(req.params.id))) !== "owner") {
      throw new AppError(404, "NOT_FOUND", "File not found");
    }
    next();
  } catch (err) {
    next(err);
  }
}

export function versionsRouter(storage: Storage): Router {
  const router = Router();

  router.get("/:id/versions", async (req, res, next) => {
    try {
      res.json({ versions: await listVersions(req.userId!, req.params.id) });
    } catch (err) {
      next(err);
    }
  });

  router.post("/:id/versions", ownerOnly, uploadFile, async (req, res, next) => {
    const tempPath = req.file?.path;
    try {
      if (!req.file) throw new AppError(400, "NO_FILE", "Please choose a file to upload");

      const type = allowedType(cleanFileName(req.file.originalname), req.file.mimetype);
      if (!type) {
        throw new AppError(400, "TYPE_NOT_ALLOWED", "Allowed types are pdf, docx, xlsx, pptx, jpg, jpeg and png");
      }
      if (!(await hasSignature(req.file.path, type.signature))) {
        throw new AppError(400, "SIGNATURE_MISMATCH", "The file content does not match its type");
      }

      const version = await uploadNewVersion(storage, {
        userId: req.userId!,
        fileId: req.params.id,
        contentType: type.contentType,
        tempPath: req.file.path,
        sizeBytes: req.file.size,
      });
      logger.info("new_version", {
        userId: req.userId,
        fileId: version.id,
        versionNo: version.versionNo,
        attempts: version.attempts,
        ip: req.ip,
        status: 200,
      });
      res.status(200).json({ id: version.id, versionNo: version.versionNo, sizeBytes: version.sizeBytes });
    } catch (err) {
      next(err);
    } finally {
      if (tempPath) {
        await rm(tempPath, { force: true }).catch(() => logger.error("temp_file_not_removed", { userId: req.userId }));
      }
    }
  });

  return router;
}

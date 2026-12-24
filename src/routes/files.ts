import { Router } from "express";
import { rm } from "node:fs/promises";
import { logger } from "../logger";
import { AppError } from "../middleware/errors";
import { uploadFile } from "../middleware/upload";
import type { Storage } from "../s3";
import { allowedType, hasSignature } from "../services/fileSignature";
import { cleanFileName, deleteFile, getDownloadUrl, listOwnFiles, uploadFirstFile } from "../services/files";

export function filesRouter(storage: Storage): Router {
  const router = Router();

  router.get("/", async (req, res, next) => {
    try {
      res.json({ files: await listOwnFiles(req.userId!) });
    } catch (err) {
      next(err);
    }
  });

  router.post("/", uploadFile, async (req, res, next) => {
    const tempPath = req.file?.path;
    try {
      if (!req.file) throw new AppError(400, "NO_FILE", "Please choose a file to upload");

      const originalName = cleanFileName(req.file.originalname);
      const type = allowedType(originalName, req.file.mimetype);
      if (originalName === "" || !type) {
        throw new AppError(400, "TYPE_NOT_ALLOWED", "Allowed types are pdf, docx, xlsx, pptx, jpg, jpeg and png");
      }
      if (!(await hasSignature(req.file.path, type.signature))) {
        throw new AppError(400, "SIGNATURE_MISMATCH", "The file content does not match its type");
      }

      const file = await uploadFirstFile(storage, {
        userId: req.userId!,
        originalName,
        contentType: type.contentType,
        tempPath: req.file.path,
        sizeBytes: req.file.size,
      });
      logger.info("upload", { userId: req.userId, fileId: file.id, sizeBytes: file.sizeBytes, ip: req.ip, status: 201 });
      res.status(201).json(file);
    } catch (err) {
      next(err);
    } finally {
      if (tempPath) {
        await rm(tempPath, { force: true }).catch(() => logger.error("temp_file_not_removed", { userId: req.userId }));
      }
    }
  });

  router.get("/:id/download", async (req, res, next) => {
    try {
      const result = await getDownloadUrl(storage, req.userId!, req.params.id, req.query.version);
      logger.info("download", { userId: req.userId, fileId: req.params.id, versionNo: result.versionNo, ip: req.ip, status: 200 });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  router.delete("/:id", async (req, res, next) => {
    try {
      const result = await deleteFile(storage, req.userId!, req.params.id);
      logger.info("delete", { userId: req.userId, fileId: result.id, s3VersionsDeleted: result.s3VersionsDeleted, ip: req.ip, status: 200 });
      res.status(200).json({ id: result.id, deleted: true });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

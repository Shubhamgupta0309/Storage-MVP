const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const express = require("express");
const multer = require("multer");
const db = require("../database");
const LocalStorageProvider = require("../storage/LocalStorageProvider");
const S3StorageProvider = require("../storage/S3StorageProvider");
const { CompressionService } = require("../services/compressionService");
const { EncryptionService } = require("../services/encryptionService");
const { StorageService } = require("../services/storageService");
const { StorageError } = require("../storage/errors");

const DEFAULT_MAX_FILE_SIZE_BYTES = Number(
  process.env.MAX_FILE_SIZE_BYTES || 100 * 1024 * 1024
);
const DEFAULT_UPLOAD_TIMEOUT_MS = Number(
  process.env.UPLOAD_TIMEOUT_MS || 120 * 1000
);

function createFileRoutes(storageService, options = {}) {
  const router = express.Router();
  const incomingTmpDir = storageService.getIncomingTmpDir();
  const maxFileSizeBytes = options.maxFileSizeBytes ?? storageService.maxFileSizeBytes ?? DEFAULT_MAX_FILE_SIZE_BYTES;
  const uploadTimeoutMs = options.uploadTimeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS;
  const authMiddleware = options.authMiddleware || null;
  const sharingService = options.sharingService || null;
  const uploadLimiter = options.uploadLimiter || ((req, res, next) => next());
  const concurrentTracker = options.concurrentTracker || null;

  const requireAuth = authMiddleware
    ? authMiddleware.authenticateRequired
    : (req, res, next) => next();
  const optionalAuth = authMiddleware
    ? authMiddleware.authenticateOptional
    : (req, res, next) => next();
  const requireUploaderRole = authMiddleware
    ? authMiddleware.requireRole("admin", "owner")
    : (req, res, next) => next();
  const trackConcurrency = concurrentTracker
    ? concurrentTracker.middleware()
    : (req, res, next) => next();

  const storage = multer.diskStorage({
    destination: (req, file, cb) => {
      fs.mkdirSync(incomingTmpDir, { recursive: true });
      cb(null, incomingTmpDir);
    },
    filename: (req, file, cb) => {
      cb(null, `${crypto.randomUUID()}.upload`);
    },
  });

  const upload = multer({
    storage,
    limits: { fileSize: maxFileSizeBytes },
  });

  function applyUploadTimeout(req, res, next) {
    req.setTimeout(uploadTimeoutMs);
    res.setTimeout(uploadTimeoutMs, () => {
      if (!res.headersSent) {
        res.status(408).json({
          error: "Upload request timed out",
          code: "UPLOAD_TIMEOUT",
        });
      }
      req.destroy();
    });
    return next();
  }

  function getActor(req) {
    if (req.user) return req.user;
    return authMiddleware ? null : { id: 1, role: "owner" };
  }

  function handleRouteError(err, res) {
    if (err instanceof StorageError) {
      return res.status(err.statusCode).json({ error: err.message, code: err.code });
    }
    if (err instanceof multer.MulterError) {
      const status = err.code === "LIMIT_FILE_SIZE" ? 413 : 400;
      return res.status(status).json({ error: err.message, code: err.code });
    }
    console.error("Unexpected file route error:", err);
    return res.status(500).json({ error: "Internal server error" });
  }

  // 1. Standard Upload API (Auth + RBAC + Rate Limit + Concurrency + Validation -> Checksum -> Compression -> Encryption -> Storage)
  router.post(
    "/upload",
    requireAuth,
    requireUploaderRole,
    uploadLimiter,
    trackConcurrency,
    applyUploadTimeout,
    (req, res) => {
      upload.single("file")(req, res, async (uploadErr) => {
        if (res.headersSent) {
          if (req.file?.path) {
            await fs.promises.rm(req.file.path, { force: true }).catch(() => {});
          }
          return;
        }
        if (uploadErr) {
          return handleRouteError(uploadErr, res);
        }
        if (!req.file) {
          return res.status(400).json({ error: "No file uploaded" });
        }

        try {
          const actor = getActor(req);
          const storageType = req.body.storage_type || req.body.storageType || "offline";
          const visibility = req.body.visibility || "private";
          const idempotencyKey =
            req.get("Idempotency-Key") || req.get("x-idempotency-key") || null;

          const { file, deduplicated } = await storageService.uploadFile({
            userId: actor.id,
            sourcePath: req.file.path,
            originalName: req.file.originalname,
            mimeType: req.file.mimetype || "application/octet-stream",
            size: req.file.size,
            storageType,
            visibility,
            idempotencyKey,
          });

          return res.status(deduplicated ? 200 : 201).json({
            message: deduplicated
              ? "Duplicate upload request returned existing file"
              : "File uploaded successfully",
            id: file.id,
            storage_type: file.storage_type,
            deduplicated,
            file,
          });
        } catch (err) {
          return handleRouteError(err, res);
        }
      });
    }
  );

  // 2. Get accessible files (scoped by role & ownership)
  router.get("/", requireAuth, (req, res) => {
    try {
      const files = storageService.listFiles({ actor: getActor(req) });
      return res.json(files);
    } catch (err) {
      return handleRouteError(err, res);
    }
  });

  // 3. Download a file (public files allow optional auth; private/shared enforce ownership/share)
  router.get("/:id/download", optionalAuth, async (req, res) => {
    try {
      const actor = getActor(req);
      const { file, stream, size, contentType } = await storageService.downloadFile({
        fileId: Number(req.params.id),
        actor,
      });

      res.attachment(file.original_name);
      res.setHeader("X-Content-Type-Options", "nosniff");
      if (contentType) {
        res.setHeader("Content-Type", contentType);
      }
      if (size != null) {
        res.setHeader("Content-Length", size);
      }

      res.on("close", () => {
        if (!stream.destroyed) stream.destroy();
      });

      stream.on("error", (streamError) => {
        console.error("Download stream error:", streamError);
        if (!res.headersSent) {
          res.status(502).json({ error: "Failed to stream file from storage" });
        } else {
          res.destroy(streamError);
        }
      });

      return stream.pipe(res);
    } catch (err) {
      return handleRouteError(err, res);
    }
  });

  // 4. Delete a file (Owner or Admin only)
  router.delete("/:id", requireAuth, async (req, res) => {
    try {
      await storageService.deleteFile({
        fileId: Number(req.params.id),
        actor: getActor(req),
      });
      return res.json({ message: "File deleted successfully" });
    } catch (err) {
      return handleRouteError(err, res);
    }
  });

  // 5. Visibility & File Sharing (Owner or Admin only)
  if (sharingService) {
    router.patch("/:id/visibility", requireAuth, (req, res) => {
      try {
        const updated = sharingService.updateVisibility({
          fileId: Number(req.params.id),
          actor: getActor(req),
          visibility: req.body?.visibility,
        });
        return res.json({ file: updated });
      } catch (err) {
        return handleRouteError(err, res);
      }
    });

    router.post("/:id/shares", requireAuth, async (req, res) => {
      try {
        const {
          shareType,
          sharedWithEmail,
          permission,
          expiresInHours,
          expiresAt,
          password,
          maxDownloads,
        } = req.body || {};

        const result = await sharingService.createShare({
          fileId: Number(req.params.id),
          actor: getActor(req),
          shareType: shareType || (sharedWithEmail ? "user" : "link"),
          sharedWithEmail,
          permission,
          expiresInHours,
          expiresAt,
          password,
          maxDownloads,
        });
        return res.status(201).json(result);
      } catch (err) {
        return handleRouteError(err, res);
      }
    });

    router.get("/:id/shares", requireAuth, (req, res) => {
      try {
        const shares = sharingService.listShares({
          fileId: Number(req.params.id),
          actor: getActor(req),
        });
        return res.json({ shares });
      } catch (err) {
        return handleRouteError(err, res);
      }
    });

    router.delete("/:id/shares/:shareId", requireAuth, (req, res) => {
      try {
        const result = sharingService.revokeShare({
          fileId: Number(req.params.id),
          shareId: Number(req.params.shareId),
          actor: getActor(req),
        });
        return res.json({ message: "Share revoked", ...result });
      } catch (err) {
        return handleRouteError(err, res);
      }
    });
  }

  // 6. Application-Level File Versioning
  router.get("/:id/versions", requireAuth, (req, res) => {
    try {
      const versions = storageService.listVersions({
        fileId: Number(req.params.id),
        actor: getActor(req),
      });
      return res.json({ versions });
    } catch (err) {
      return handleRouteError(err, res);
    }
  });

  router.post(
    "/:id/versions",
    requireAuth,
    requireUploaderRole,
    uploadLimiter,
    trackConcurrency,
    applyUploadTimeout,
    (req, res) => {
      upload.single("file")(req, res, async (uploadErr) => {
        if (res.headersSent) {
          if (req.file?.path) {
            await fs.promises.rm(req.file.path, { force: true }).catch(() => {});
          }
          return;
        }
        if (uploadErr) {
          return handleRouteError(uploadErr, res);
        }
        if (!req.file) {
          return res.status(400).json({ error: "No file uploaded" });
        }

        try {
          const storageType =
            req.body.storage_type || req.body.storageType || null;
          const result = await storageService.uploadNewVersion({
            fileId: Number(req.params.id),
            actor: getActor(req),
            sourcePath: req.file.path,
            originalName: req.file.originalname,
            mimeType: req.file.mimetype || "application/octet-stream",
            size: req.file.size,
            storageType,
          });
          return res.status(201).json({
            message: "New version uploaded successfully",
            ...result,
          });
        } catch (err) {
          return handleRouteError(err, res);
        }
      });
    }
  );

  router.get("/:id/versions/:versionNumber/download", optionalAuth, async (req, res) => {
    try {
      const { file, versionNumber, stream, size, contentType } =
        await storageService.downloadVersion({
          fileId: Number(req.params.id),
          versionNumber: Number(req.params.versionNumber),
          actor: getActor(req),
        });

      res.attachment(`v${versionNumber}-${file.original_name}`);
      res.setHeader("X-Content-Type-Options", "nosniff");
      if (contentType) res.setHeader("Content-Type", contentType);
      if (size != null) res.setHeader("Content-Length", size);

      res.on("close", () => {
        if (!stream.destroyed) stream.destroy();
      });

      stream.on("error", (streamError) => {
        console.error("Version download stream error:", streamError);
        if (!res.headersSent) {
          res.status(502).json({ error: "Failed to stream file version" });
        } else {
          res.destroy(streamError);
        }
      });

      return stream.pipe(res);
    } catch (err) {
      return handleRouteError(err, res);
    }
  });

  router.post("/:id/versions/:versionNumber/restore", requireAuth, async (req, res) => {
    try {
      const result = await storageService.restoreVersion({
        fileId: Number(req.params.id),
        versionNumber: Number(req.params.versionNumber),
        actor: getActor(req),
      });
      return res.status(201).json({
        message: "Version restored as new latest version",
        ...result,
      });
    } catch (err) {
      return handleRouteError(err, res);
    }
  });

  // 7. Resumable / Chunked Multipart Upload Endpoints
  router.post(
    "/multipart/init",
    requireAuth,
    requireUploaderRole,
    uploadLimiter,
    async (req, res) => {
      try {
        const actor = getActor(req);
        const { original_name, mime_type, total_size, part_size, storage_type } =
          req.body || {};

        if (!original_name) {
          return res.status(400).json({ error: "original_name is required" });
        }

        const idempotencyKey =
          req.get("Idempotency-Key") || req.get("x-idempotency-key") || null;

        const result = await storageService.initMultipartUpload({
          userId: actor.id,
          originalName: original_name,
          mimeType: mime_type || "application/octet-stream",
          totalSize: total_size != null ? Number(total_size) : null,
          partSize: part_size != null ? Number(part_size) : 5 * 1024 * 1024,
          storageType: storage_type || "offline",
          idempotencyKey,
        });

        return res.status(result.deduplicated ? 200 : 201).json({
          uploadId: result.session.id,
          storage_type: result.session.storage_type,
          status: result.session.status,
          completedParts: JSON.parse(result.session.completed_parts_json || "[]"),
          expiresAt: result.session.expires_at,
          file: result.file || null,
          deduplicated: result.deduplicated,
        });
      } catch (err) {
        return handleRouteError(err, res);
      }
    }
  );

  router.put(
    "/multipart/:uploadId/parts/:partNumber",
    requireAuth,
    requireUploaderRole,
    trackConcurrency,
    applyUploadTimeout,
    express.raw({ type: "*/*", limit: "25mb" }),
    async (req, res) => {
      try {
        if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
          return res.status(400).json({ error: "Part body must be non-empty" });
        }

        const actor = getActor(req);
        const result = await storageService.uploadMultipartPart({
          uploadId: req.params.uploadId,
          userId: actor.id,
          partNumber: Number(req.params.partNumber),
          body: req.body,
          contentLength: req.body.length,
        });

        return res.json(result);
      } catch (err) {
        return handleRouteError(err, res);
      }
    }
  );

  router.post(
    "/multipart/:uploadId/complete",
    requireAuth,
    requireUploaderRole,
    async (req, res) => {
      try {
        const actor = getActor(req);
        const result = await storageService.completeMultipartUpload({
          uploadId: req.params.uploadId,
          userId: actor.id,
        });

        return res.status(result.deduplicated ? 200 : 201).json({
          message: "Multipart upload completed successfully",
          id: result.file.id,
          file: result.file,
          deduplicated: result.deduplicated,
        });
      } catch (err) {
        return handleRouteError(err, res);
      }
    }
  );

  router.delete("/multipart/:uploadId", requireAuth, async (req, res) => {
    try {
      const actor = getActor(req);
      const result = await storageService.abortMultipartUpload({
        uploadId: req.params.uploadId,
        userId: actor.id,
      });
      return res.json(result);
    } catch (err) {
      return handleRouteError(err, res);
    }
  });

  return router;
}

module.exports = { createFileRoutes };

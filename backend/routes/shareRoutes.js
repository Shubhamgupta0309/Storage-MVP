const express = require("express");
const { StorageError } = require("../storage/errors");

function createShareRoutes({ sharingService }) {
  const router = express.Router();

  function handleError(err, res) {
    if (err instanceof StorageError) {
      return res.status(err.statusCode).json({ error: err.message, code: err.code });
    }
    console.error("Share route error:", err);
    return res.status(500).json({ error: "Internal server error" });
  }

  // View metadata for a sharing link (supports optional password via header)
  router.get("/:token", async (req, res) => {
    try {
      const password = req.get("x-share-password") || req.query.password || null;
      const result = await sharingService.viewSharedLink({
        rawToken: req.params.token,
        password,
      });
      return res.json(result);
    } catch (err) {
      return handleError(err, res);
    }
  });

  // Download via sharing link (GET with x-share-password or POST with body.password)
  async function handleShareDownload(req, res) {
    try {
      const password =
        req.body?.password || req.get("x-share-password") || null;
      const { file, stream, size, contentType } =
        await sharingService.downloadSharedLink({
          rawToken: req.params.token,
          password,
        });

      res.attachment(file.original_name);
      res.setHeader("X-Content-Type-Options", "nosniff");
      if (contentType) res.setHeader("Content-Type", contentType);
      if (size != null) res.setHeader("Content-Length", size);

      stream.on("error", (streamErr) => {
        console.error("Shared download stream error:", streamErr);
        if (!res.headersSent) {
          res.status(502).json({ error: "Failed to stream shared file" });
        } else {
          res.destroy(streamErr);
        }
      });

      return stream.pipe(res);
    } catch (err) {
      return handleError(err, res);
    }
  }

  router.get("/:token/download", handleShareDownload);
  router.post("/:token/download", handleShareDownload);

  return router;
}

module.exports = { createShareRoutes };

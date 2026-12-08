
const express = require("express");
const multer = require("multer");
const path = require("path");
const fs = require("fs");
const {
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
} = require("@aws-sdk/client-s3");
const db = require("../database");
const s3 = require("../config/s3");

const router = express.Router();

const BUCKET_NAME = process.env.S3_BUCKET || "storage-mvp";
const uploadsDir = path.join(__dirname, "..", "uploads");

// Create uploads folder if it doesn't exist
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

function removeLocalFileIfExists(filePath) {
  if (filePath && fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
  }
}

async function closeStreamAndRemoveFile(stream, filePath) {
  if (stream && !stream.closed) {
    await new Promise((resolve) => {
      stream.once("close", resolve);
      stream.destroy();
    });
  }
  removeLocalFileIfExists(filePath);
}

function isS3NotFound(error) {
  return (
    error?.name === "NoSuchKey" ||
    error?.Code === "NoSuchKey" ||
    error?.$metadata?.httpStatusCode === 404
  );
}

// Multer configuration
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, uploadsDir);
  },

  filename: (req, file, cb) => {
    const uniqueName =
      Date.now() + "-" +
      Math.round(Math.random() * 1E9) +
      path.extname(file.originalname);

    cb(null, uniqueName);
  }
});

const upload = multer({ storage });

// 1. Upload API
router.post("/upload", upload.single("file"), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({
      error: "No file uploaded"
    });
  }

  const rawStorageType = req.body.storage_type || req.body.storageType || "offline";
  const storageType = String(rawStorageType).toLowerCase();

  if (storageType !== "offline" && storageType !== "online") {
    removeLocalFileIfExists(req.file.path);
    return res.status(400).json({
      error: "Invalid storage type. Must be 'offline' or 'online'."
    });
  }

  let uploadedToS3 = false;

  try {
    if (storageType === "online") {
      const fileStream = fs.createReadStream(req.file.path);
      try {
        await s3.send(
          new PutObjectCommand({
            Bucket: BUCKET_NAME,
            Key: req.file.filename,
            Body: fileStream,
            ContentLength: req.file.size,
            ContentType: req.file.mimetype || "application/octet-stream",
          })
        );
        uploadedToS3 = true;
      } catch (s3Error) {
        console.error("S3 upload error:", s3Error);
        await closeStreamAndRemoveFile(fileStream, req.file.path);
        return res.status(502).json({
          error: "Failed to upload file to online storage"
        });
      }

      // Remove temporary Multer disk file after uploading to S3
      await closeStreamAndRemoveFile(fileStream, req.file.path);
    }

    const result = db.prepare(`
      INSERT INTO files (original_name, filename, size, storage_type)
      VALUES (?, ?, ?, ?)
    `).run(
      req.file.originalname,
      req.file.filename,
      req.file.size,
      storageType
    );

    res.status(201).json({
      message: "File uploaded successfully",
      id: result.lastInsertRowid,
      storage_type: storageType
    });

  } catch (error) {
    console.error("Upload metadata error:", error);
    removeLocalFileIfExists(req.file.path);

    if (uploadedToS3) {
      try {
        await s3.send(
          new DeleteObjectCommand({
            Bucket: BUCKET_NAME,
            Key: req.file.filename,
          })
        );
      } catch (cleanupError) {
        console.error("Failed to clean up S3 object after DB error:", cleanupError);
      }
    }

    res.status(500).json({
      error: "Failed to save file metadata"
    });
  }
});

// 2. Get all files
router.get("/", (req, res) => {
  const files = db.prepare(`
    SELECT id, original_name, filename, size, storage_type, created_at
    FROM files
    ORDER BY id DESC
  `).all();

  res.json(files);
});


// 3. Download a file
router.get("/:id/download", async (req, res) => {
  const file = db.prepare(
    "SELECT * FROM files WHERE id = ?"
  ).get(req.params.id);

  if (!file) {
    return res.status(404).json({
      error: "File not found in database"
    });
  }

  if (file.storage_type === "online") {
    try {
      const s3Response = await s3.send(
        new GetObjectCommand({
          Bucket: BUCKET_NAME,
          Key: file.filename,
        })
      );

      res.attachment(file.original_name);
      if (s3Response.ContentType) {
        res.setHeader("Content-Type", s3Response.ContentType);
      }
      if (s3Response.ContentLength != null) {
        res.setHeader("Content-Length", s3Response.ContentLength);
      }

      s3Response.Body.on("error", (streamError) => {
        console.error("S3 download stream error:", streamError);
        if (!res.headersSent) {
          res.status(502).json({
            error: "Failed to stream file from online storage"
          });
        } else {
          res.destroy(streamError);
        }
      });

      return s3Response.Body.pipe(res);
    } catch (s3Error) {
      if (isS3NotFound(s3Error)) {
        return res.status(404).json({
          error: "Physical file not found in online storage",
          filename: file.filename
        });
      }

      console.error("S3 download error:", s3Error);
      return res.status(502).json({
        error: "Failed to download file from online storage"
      });
    }
  }

  const filePath = path.join(uploadsDir, file.filename);

  if (!fs.existsSync(filePath)) {
    return res.status(404).json({
      error: "Physical file not found",
      filename: file.filename
    });
  }

  res.download(filePath, file.original_name);
});


// 4. Delete a file
router.delete("/:id", async (req, res) => {
  const file = db.prepare(
    "SELECT * FROM files WHERE id = ?"
  ).get(req.params.id);

  if (!file) {
    return res.status(404).json({
      error: "File not found"
    });
  }

  if (file.storage_type === "online") {
    try {
      await s3.send(
        new DeleteObjectCommand({
          Bucket: BUCKET_NAME,
          Key: file.filename,
        })
      );
    } catch (s3Error) {
      console.error("S3 delete error:", s3Error);
      return res.status(502).json({
        error: "Failed to delete file from online storage"
      });
    }
  } else {
    const filePath = path.join(uploadsDir, file.filename);
    removeLocalFileIfExists(filePath);
  }

  db.prepare("DELETE FROM files WHERE id = ?")
    .run(req.params.id);

  res.json({
    message: "File deleted successfully"
  });
});

module.exports = router;

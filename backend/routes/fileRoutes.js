
const express = require("express");
const multer = require("multer");
const path = require("path");
const fs = require("fs");
const db = require("../database");

const router = express.Router();

const uploadsDir = path.join(__dirname, "..", "uploads");

// Create uploads folder if it doesn't exist
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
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
router.post("/upload", upload.single("file"), (req, res) => {
  if (!req.file) {
    return res.status(400).json({
      error: "No file uploaded"
    });
  }

  try {
    const result = db.prepare(`
      INSERT INTO files (original_name, filename, size, storage_type)
      VALUES (?, ?, ?, ?)
    `).run(
      req.file.originalname,
      req.file.filename,
      req.file.size,
      "offline"
    );

    res.status(201).json({
      message: "File uploaded successfully",
      id: result.lastInsertRowid
    });

  } catch (error) {
    fs.unlinkSync(req.file.path);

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

module.exports = router;

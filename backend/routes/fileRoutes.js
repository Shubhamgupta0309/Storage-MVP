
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


// 3. Download a file
router.get("/:id/download", (req, res) => {
  const file = db.prepare(
    "SELECT * FROM files WHERE id = ?"
  ).get(req.params.id);

  if (!file) {
    return res.status(404).json({
      error: "File not found in database"
    });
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
router.delete("/:id", (req, res) => {
  const file = db.prepare(
    "SELECT * FROM files WHERE id = ?"
  ).get(req.params.id);

  if (!file) {
    return res.status(404).json({
      error: "File not found"
    });
  }

  const filePath = path.join(uploadsDir, file.filename);

  if (fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
  }

  db.prepare("DELETE FROM files WHERE id = ?")
    .run(req.params.id);

  res.json({
    message: "File deleted successfully"
  });
});

module.exports = router;

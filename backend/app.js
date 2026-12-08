const path = require("path");
const express = require("express");
const cors = require("cors");

const defaultDb = require("./database");
const LocalStorageProvider = require("./storage/LocalStorageProvider");
const S3StorageProvider = require("./storage/S3StorageProvider");
const AuthService = require("./services/authService");
const { CompressionService } = require("./services/compressionService");
const { EncryptionService } = require("./services/encryptionService");
const { StorageService } = require("./services/storageService");
const { SharingService } = require("./services/sharingService");
const { createAuthMiddleware } = require("./middleware/auth");
const { createRateLimiters, ConcurrentUploadTracker } = require("./middleware/rateLimiter");
const { createAuthRoutes } = require("./routes/authRoutes");
const { createFileRoutes } = require("./routes/fileRoutes");
const { createShareRoutes } = require("./routes/shareRoutes");

function createApp(options = {}) {
  const db = options.db || defaultDb;

  const localProvider =
    options.localProvider ||
    new LocalStorageProvider({
      rootDir:
        process.env.LOCAL_STORAGE_ROOT ||
        path.join(__dirname, "..", "storage-data"),
      legacyDir: path.join(__dirname, "uploads"),
    });

  const s3Provider = options.s3Provider || new S3StorageProvider();
  const compressionService =
    options.compressionService !== undefined
      ? options.compressionService
      : new CompressionService();
  const encryptionService =
    options.encryptionService !== undefined
      ? options.encryptionService
      : new EncryptionService({
          masterKey: options.masterKey || process.env.ENCRYPTION_MASTER_KEY,
          retiredKeys: options.retiredKeys,
        });

  const authService =
    options.authService ||
    new AuthService({
      db,
      jwtSecret: options.jwtSecret || process.env.JWT_SECRET,
      maxFailedAttempts: options.maxFailedAttempts,
      lockoutDurationMs: options.lockoutDurationMs,
    });

  const storageService =
    options.storageService ||
    new StorageService({
      db,
      localProvider,
      s3Provider,
      compressionService,
      encryptionService,
      maxFileSizeBytes: options.maxFileSizeBytes,
    });

  const sharingService =
    options.sharingService ||
    new SharingService({ db, storageService });

  const authMiddleware = createAuthMiddleware(authService);
  const { apiLimiter, uploadLimiter, loginLimiter } = createRateLimiters(
    options.rateLimits || {}
  );
  const concurrentTracker = new ConcurrentUploadTracker(
    options.maxConcurrentUploadsPerUser
  );

  const app = express();

  const corsOrigins = (process.env.CORS_ORIGIN || "http://localhost:5173")
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean);

  app.use(
    cors({
      origin: (origin, callback) => {
        if (!origin || corsOrigins.includes(origin) || corsOrigins.includes("*")) {
          return callback(null, true);
        }
        return callback(new Error("Origin not allowed by CORS"));
      },
    })
  );

  app.use(express.json());

  app.get("/", (req, res) => {
    res.json({ message: "Hello from the backend!" });
  });

  app.use("/api", authMiddleware.authenticateOptional, apiLimiter);
  app.use(
    "/api/auth",
    createAuthRoutes({ authService, authMiddleware, loginLimiter })
  );
  app.use(
    "/api/files",
    createFileRoutes(storageService, {
      authMiddleware,
      sharingService,
      uploadLimiter,
      concurrentTracker,
      maxFileSizeBytes: options.maxFileSizeBytes,
      uploadTimeoutMs: options.uploadTimeoutMs,
    })
  );
  app.use("/api/shares", createShareRoutes({ sharingService }));

  return {
    app,
    db,
    authService,
    storageService,
    sharingService,
    authMiddleware,
    compressionService,
    encryptionService,
  };
}

module.exports = { createApp };

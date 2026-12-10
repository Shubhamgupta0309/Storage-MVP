const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Readable } = require("node:stream");
const express = require("express");
const Database = require("better-sqlite3");
const { S3Client } = require("@aws-sdk/client-s3");

const { createDatabase } = require("../db/migrator");
const LocalStorageProvider = require("../storage/LocalStorageProvider");
const S3StorageProvider = require("../storage/S3StorageProvider");
const {
  validateStorageKey,
  buildUserStorageKey,
} = require("../storage/StorageProvider");
const {
  StorageNotFoundError,
  StorageValidationError,
  StorageConnectionError,
} = require("../storage/errors");
const { StorageService } = require("../services/storageService");
const { createFileRoutes } = require("../routes/fileRoutes");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function streamToString(stream) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    stream.on("data", (c) => chunks.push(Buffer.from(c)));
    stream.on("error", reject);
    stream.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

function createMockS3Client() {
  const objects = new Map();
  const multiparts = new Map();
  let uploadSeq = 0;

  const client = new S3Client({
    region: "us-east-1",
    endpoint: "http://localhost:9000",
    forcePathStyle: true,
    credentials: { accessKeyId: "test", secretAccessKey: "test" },
  });

  client.send = async (command) => {
    const name = command.constructor.name;
    const input = command.input;

    if (name === "PutObjectCommand") {
      let buf;
      if (Buffer.isBuffer(input.Body)) {
        buf = input.Body;
      } else {
        const chunks = [];
        for await (const chunk of input.Body) {
          chunks.push(Buffer.from(chunk));
        }
        buf = Buffer.concat(chunks);
      }
      objects.set(input.Key, {
        body: buf,
        contentType: input.ContentType || "application/octet-stream",
        etag: `"mock-${buf.length}"`,
        lastModified: new Date(),
      });
      return { ETag: `"mock-${buf.length}"` };
    }

    if (name === "GetObjectCommand") {
      const obj = objects.get(input.Key);
      if (!obj) {
        const err = new Error("NoSuchKey");
        err.name = "NoSuchKey";
        err.$metadata = { httpStatusCode: 404 };
        throw err;
      }
      return {
        Body: Readable.from(obj.body),
        ContentLength: obj.body.length,
        ContentType: obj.contentType,
        ETag: obj.etag,
      };
    }

    if (name === "HeadObjectCommand") {
      const obj = objects.get(input.Key);
      if (!obj) {
        const err = new Error("NotFound");
        err.name = "NotFound";
        err.$metadata = { httpStatusCode: 404 };
        throw err;
      }
      return {
        ContentLength: obj.body.length,
        ContentType: obj.contentType,
        ETag: obj.etag,
        LastModified: obj.lastModified,
      };
    }

    if (name === "DeleteObjectCommand") {
      objects.delete(input.Key);
      return {};
    }

    if (name === "CreateMultipartUploadCommand") {
      const uploadId = `mp-${++uploadSeq}`;
      multiparts.set(uploadId, {
        key: input.Key,
        contentType: input.ContentType,
        parts: new Map(),
      });
      return { UploadId: uploadId };
    }

    if (name === "UploadPartCommand") {
      const mp = multiparts.get(input.UploadId);
      let buf;
      if (Buffer.isBuffer(input.Body)) {
        buf = input.Body;
      } else if (input.Body instanceof Uint8Array) {
        buf = Buffer.from(input.Body);
      } else {
        const chunks = [];
        for await (const chunk of input.Body) {
          chunks.push(Buffer.from(chunk));
        }
        buf = Buffer.concat(chunks);
      }
      const etag = `"part-${input.PartNumber}-${buf.length}"`;
      mp.parts.set(input.PartNumber, { buf, etag });
      return { ETag: etag };
    }

    if (name === "CompleteMultipartUploadCommand") {
      const mp = multiparts.get(input.UploadId);
      const ordered = input.MultipartUpload.Parts
        .slice()
        .sort((a, b) => a.PartNumber - b.PartNumber)
        .map((p) => mp.parts.get(p.PartNumber).buf);
      const full = Buffer.concat(ordered);
      objects.set(input.Key, {
        body: full,
        contentType: mp.contentType || "application/octet-stream",
        etag: `"mp-complete-${full.length}"`,
        lastModified: new Date(),
      });
      multiparts.delete(input.UploadId);
      return { ETag: `"mp-complete-${full.length}"` };
    }

    if (name === "AbortMultipartUploadCommand") {
      multiparts.delete(input.UploadId);
      return {};
    }

    throw new Error(`Unsupported mock S3 command: ${name}`);
  };

  client.objects = objects;
  return client;
}

test("Migration 001 backs up legacy DB, preserves rows, and enforces foreign keys & WAL", () => {
  const tmp = makeTempDir("phase1-mig-");
  const dbPath = path.join(tmp, "storage.db");
  const backupDir = path.join(tmp, "backups");

  try {
    // Seed a legacy DB matching pre-Phase 1 schema
    const legacy = new Database(dbPath);
    legacy.exec(`
      CREATE TABLE files (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        original_name TEXT NOT NULL,
        filename TEXT NOT NULL,
        size INTEGER NOT NULL,
        storage_type TEXT NOT NULL DEFAULT 'offline',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
      INSERT INTO files (id, original_name, filename, size, storage_type)
      VALUES
        (3, 'resume.pdf', '1796724903699-87229711.pdf', 67493, 'offline'),
        (17, 'research.pdf', '1796729288162-264053150.pdf', 256614, 'online');
    `);
    legacy.close();

    const db = createDatabase(dbPath, { backupDir });
    try {
      const backups = fs.readdirSync(backupDir);
      assert.equal(backups.length, 1, "Pre-migration backup must be created");

      assert.equal(db.pragma("foreign_keys", { simple: true }), 1);
      assert.equal(db.pragma("journal_mode", { simple: true }), "wal");

      const migratedFiles = db.prepare("SELECT * FROM files ORDER BY id").all();
      assert.equal(migratedFiles.length, 2);
      assert.equal(migratedFiles[0].storage_key, "1796724903699-87229711.pdf");
      assert.equal(migratedFiles[0].legacy_path_mode, 1);
      assert.equal(migratedFiles[1].storage_key, "1796729288162-264053150.pdf");

      const versions = db.prepare("SELECT * FROM file_versions ORDER BY file_id").all();
      assert.equal(versions.length, 2);
      assert.equal(versions[0].version_number, 1);

      assert.throws(() => {
        db.prepare(`
          INSERT INTO files (user_id, original_name, storage_key, storage_type, size)
          VALUES (9999, 'bad.txt', 'users/user-9999/00000000-0000-4000-8000-000000000000', 'offline', 10)
        `).run();
      }, /FOREIGN KEY constraint failed/);
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Migration 001 does not create a system owner for a fresh database", () => {
  const tmp = makeTempDir("phase1-empty-mig-");
  const dbPath = path.join(tmp, "storage.db");

  try {
    const db = createDatabase(dbPath, { backupDir: path.join(tmp, "backups") });
    try {
      assert.deepEqual(db.prepare("SELECT name, email FROM users").all(), []);
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Storage key validation blocks path traversal and LocalStorageProvider writes atomically", async () => {
  const tmp = makeTempDir("phase1-local-");
  const rootDir = path.join(tmp, "storage-data");
  const legacyDir = path.join(tmp, "uploads");
  fs.mkdirSync(legacyDir, { recursive: true });
  fs.writeFileSync(path.join(legacyDir, "legacy-file.txt"), "legacy payload");

  try {
    assert.throws(() => validateStorageKey("../secret.txt"), StorageValidationError);
    assert.throws(
      () => validateStorageKey("users/user-1/../../evil"),
      StorageValidationError
    );
    assert.throws(
      () => validateStorageKey("users\\user-1\\abc"),
      StorageValidationError
    );
    assert.throws(
      () => validateStorageKey("users/user-1/not-a-uuid"),
      StorageValidationError
    );

    const provider = new LocalStorageProvider({ rootDir, legacyDir });
    const key = buildUserStorageKey(101);
    const buffer = Buffer.from("atomic local upload content");

    await provider.upload({ key, buffer });
    assert.equal(await provider.exists({ key }), true);
    const meta = await provider.getMetadata({ key });
    assert.equal(meta.size, buffer.length);

    // Ensure no leftover .part files remain in tmpDir
    const leftoverTmp = fs
      .readdirSync(provider.tmpDir)
      .filter((name) => name.endsWith(".part"));
    assert.deepEqual(leftoverTmp, []);

    const dl = await provider.download({ key });
    assert.equal(await streamToString(dl.stream), buffer.toString("utf8"));

    // Legacy read support works without moving legacy files
    const legacyDl = await provider.download({
      key: "legacy-file.txt",
      legacyPathMode: true,
    });
    assert.equal(await streamToString(legacyDl.stream), "legacy payload");

    await assert.rejects(
      () => provider.download({ key: buildUserStorageKey(101) }),
      StorageNotFoundError
    );

    assert.equal(await provider.delete({ key }), true);
    assert.equal(await provider.exists({ key }), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("S3StorageProvider handles standard upload, multipart threshold, download, delete, and connection errors", async () => {
  const mockClient = createMockS3Client();
  const provider = new S3StorageProvider({
    client: mockClient,
    bucket: "storage-mvp",
    multipartThresholdBytes: 5 * 1024 * 1024, // 5 MB threshold
    partSizeBytes: 5 * 1024 * 1024,
  });

  const smallKey = buildUserStorageKey(101);
  await provider.upload({
    key: smallKey,
    buffer: Buffer.from("small s3 payload"),
    size: 16,
    contentType: "text/plain",
  });
  assert.equal(await provider.exists({ key: smallKey }), true);

  // Stream >= 5 MB exercises @aws-sdk/lib-storage multipart upload
  const bigKey = buildUserStorageKey(102);
  const bigPayload = Buffer.alloc(6 * 1024 * 1024, 65);
  await provider.upload({
    key: bigKey,
    stream: Readable.from(bigPayload),
    size: bigPayload.length,
    contentType: "application/octet-stream",
  });
  assert.equal((await provider.getMetadata({ key: bigKey })).size, 6 * 1024 * 1024);

  const dl = await provider.download({ key: bigKey });
  assert.equal((await streamToString(dl.stream)).length, 6 * 1024 * 1024);

  await provider.delete({ key: bigKey });
  assert.equal(await provider.exists({ key: bigKey }), false);

  await assert.rejects(
    () => provider.download({ key: bigKey }),
    StorageNotFoundError
  );

  const failingProvider = new S3StorageProvider({
    client: {
      async send() {
        throw new Error("ECONNREFUSED");
      },
    },
    bucket: "storage-mvp",
  });
  await assert.rejects(
    () =>
      failingProvider.upload({
        key: buildUserStorageKey(103),
        buffer: Buffer.from("fail"),
        size: 4,
      }),
    StorageConnectionError
  );
});

test("Concurrent multi-user uploads avoid collisions, enforce idempotency, and support multipart & cleanup", async () => {
  const tmp = makeTempDir("phase1-conc-");
  const dbPath = path.join(tmp, "storage.db");
  const rootDir = path.join(tmp, "storage-data");
  const db = createDatabase(dbPath, { backupDir: path.join(tmp, "backups") });

  try {
    const ownerRole = db.prepare("SELECT id FROM roles WHERE name = 'owner'").get();
    for (const [id, name, email] of [
      [1, "Test Owner", "test-owner@example.com"],
      [101, "Shubham", "shubham@example.com"],
      [102, "User 2", "user2@example.com"],
      [103, "Darsh", "darsh@example.com"],
    ]) {
      db.prepare(`
        INSERT INTO users (id, name, email, password_hash, role_id)
        VALUES (?, ?, ?, 'hash', ?)
      `).run(id, name, email, ownerRole.id);
    }

    const localProvider = new LocalStorageProvider({
      rootDir,
      legacyDir: path.join(tmp, "legacy"),
    });
    const s3Provider = new S3StorageProvider({
      client: createMockS3Client(),
      bucket: "storage-mvp",
    });
    const service = new StorageService({ db, localProvider, s3Provider });

    const uploads = [
      { userId: 101, name: "resume.pdf", body: "shubham resume", type: "offline" },
      { userId: 102, name: "resume.pdf", body: "user2 resume", type: "offline" },
      { userId: 102, name: "report.xlsx", body: "user2 report", type: "online" },
      { userId: 103, name: "photo.png", body: "darsh photo", type: "online" },
      { userId: 101, name: "resume.pdf", body: "shubham resume v2", type: "online" },
    ];

    const results = await Promise.all(
      uploads.map((item, idx) => {
        const tmpFile = path.join(service.getIncomingTmpDir(), `src-${idx}.tmp`);
        fs.writeFileSync(tmpFile, item.body);
        return service.uploadFile({
          userId: item.userId,
          sourcePath: tmpFile,
          originalName: item.name,
          mimeType: "application/octet-stream",
          size: Buffer.byteLength(item.body),
          storageType: item.type,
        });
      })
    );

    const dbRows = db.prepare("SELECT * FROM files").all();
    assert.equal(dbRows.length, 5);
    const uniqueKeys = new Set(dbRows.map((r) => r.storage_key));
    assert.equal(uniqueKeys.size, 5, "Every concurrent upload must receive a unique UUID key");

    for (const [idx, res] of results.entries()) {
      const dl = await service.downloadFile({
        fileId: res.file.id,
        actor: { id: res.file.user_id, role: "owner" },
      });
      const downloadedText = await streamToString(dl.stream);
      assert.equal(downloadedText, uploads[idx].body);
    }

    // Idempotency key deduplication
    const idemTmp1 = path.join(service.getIncomingTmpDir(), "idem-1.tmp");
    const idemTmp2 = path.join(service.getIncomingTmpDir(), "idem-2.tmp");
    fs.writeFileSync(idemTmp1, "idempotent payload");
    fs.writeFileSync(idemTmp2, "idempotent payload");

    const first = await service.uploadFile({
      userId: 101,
      sourcePath: idemTmp1,
      originalName: "idem.txt",
      size: 18,
      storageType: "offline",
      idempotencyKey: "req-abc-123",
    });
    const second = await service.uploadFile({
      userId: 101,
      sourcePath: idemTmp2,
      originalName: "idem.txt",
      size: 18,
      storageType: "offline",
      idempotencyKey: "req-abc-123",
    });
    assert.equal(first.deduplicated, false);
    assert.equal(second.deduplicated, true);
    assert.equal(second.file.id, first.file.id);

    // Resumable multipart upload via Express HTTP routes
    const app = express();
    app.use(express.json());
    app.use("/api/files", createFileRoutes(service));

    const server = await new Promise((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}/api/files`;

    try {
      const initRes = await fetch(`${baseUrl}/multipart/init`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          original_name: "chunked.bin",
          storage_type: "offline",
          total_size: 10,
        }),
      });
      assert.equal(initRes.status, 201);
      const { uploadId } = await initRes.json();

      assert.equal(
        (
          await fetch(`${baseUrl}/multipart/${uploadId}/parts/1`, {
            method: "PUT",
            body: "HELLO",
          })
        ).status,
        200
      );
      assert.equal(
        (
          await fetch(`${baseUrl}/multipart/${uploadId}/parts/2`, {
            method: "PUT",
            body: "WORLD",
          })
        ).status,
        200
      );

      const compRes = await fetch(`${baseUrl}/multipart/${uploadId}/complete`, {
        method: "POST",
      });
      assert.equal(compRes.status, 201);
      const compBody = await compRes.json();
      assert.equal(compBody.file.size, 10);

      const dlRes = await fetch(`${baseUrl}/${compBody.id}/download`);
      assert.equal(await dlRes.text(), "HELLOWORLD");
    } finally {
      server.close();
    }

    // Expired session + stale temp file cleanup
    const expiredInit = await service.initMultipartUpload({
      userId: 101,
      originalName: "abandoned.bin",
      storageType: "offline",
    });
    db.prepare(`
      UPDATE upload_sessions SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?
    `).run(expiredInit.session.id);

    const staleTmp = path.join(service.getIncomingTmpDir(), "stale.upload");
    fs.writeFileSync(staleTmp, "stale");
    const past = new Date(Date.now() - 2 * 60 * 60 * 1000);
    fs.utimesSync(staleTmp, past, past);

    const cleanup = await service.cleanupExpiredResources({ tempMaxAgeMs: 60 * 1000 });
    assert.equal(cleanup.cleanedSessions, 1);
    assert.equal(cleanup.cleanedTempFiles, 1);
    assert.equal(
      db.prepare("SELECT status FROM upload_sessions WHERE id = ?").get(expiredInit.session.id).status,
      "expired"
    );
  } finally {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

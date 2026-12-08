const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Readable } = require("node:stream");
const { S3Client } = require("@aws-sdk/client-s3");

const { createDatabase } = require("../db/migrator");
const LocalStorageProvider = require("../storage/LocalStorageProvider");
const S3StorageProvider = require("../storage/S3StorageProvider");
const { EncryptionService } = require("../services/encryptionService");
const { CompressionService } = require("../services/compressionService");
const { createApp } = require("../app");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createMockS3Client() {
  const objects = new Map();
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
        for await (const chunk of input.Body) chunks.push(Buffer.from(chunk));
        buf = Buffer.concat(chunks);
      }
      objects.set(input.Key, {
        body: buf,
        contentType: input.ContentType || "application/octet-stream",
        etag: `"mock-${buf.length}"`,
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
    if (name === "DeleteObjectCommand") {
      objects.delete(input.Key);
      return {};
    }
    throw new Error(`Unsupported mock S3 command: ${name}`);
  };
  return client;
}

async function setupTestServer(options = {}) {
  const tmp = makeTempDir("phase2-");
  const dbPath = path.join(tmp, "storage.db");
  const rootDir = path.join(tmp, "storage-data");
  const db = createDatabase(dbPath, { backupDir: path.join(tmp, "backups") });

  const localProvider = new LocalStorageProvider({
    rootDir,
    legacyDir: path.join(tmp, "uploads"),
  });
  const s3Provider = new S3StorageProvider({
    client: createMockS3Client(),
    bucket: "storage-mvp",
  });

  const masterKey =
    options.masterKey || crypto.randomBytes(32).toString("hex");
  const jwtSecret =
    options.jwtSecret || crypto.randomBytes(32).toString("hex");

  const bundle = createApp({
    db,
    localProvider,
    s3Provider,
    masterKey,
    retiredKeys: options.retiredKeys,
    jwtSecret,
    maxFailedAttempts: options.maxFailedAttempts ?? 5,
    lockoutDurationMs: options.lockoutDurationMs ?? 60_000,
    rateLimits: options.rateLimits || { apiMaxPerMin: 500, uploadMaxPerMin: 50, loginMaxPerMin: 100 },
    maxConcurrentUploadsPerUser: options.maxConcurrentUploadsPerUser ?? 3,
    maxFileSizeBytes: options.maxFileSizeBytes ?? 10 * 1024 * 1024,
  });

  const server = await new Promise((resolve) => {
    const s = bundle.app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}/api`;

  return {
    ...bundle,
    tmp,
    rootDir,
    masterKey,
    server,
    baseUrl,
    cleanup() {
      server.close();
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    },
  };
}

test("Auth enforces Argon2id hashing, JWT verification, and 5-attempt lockout", async () => {
  const ctx = await setupTestServer();
  try {
    const regRes = await fetch(`${ctx.baseUrl}/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Alice",
        email: "alice@example.com",
        password: "StrongPassword123!",
        role: "admin", // must be ignored
      }),
    });
    assert.equal(regRes.status, 201);
    const regBody = await regRes.json();
    assert.equal(regBody.user.role, "owner");

    const dbUser = ctx.db
      .prepare("SELECT password_hash FROM users WHERE email = ?")
      .get("alice@example.com");
    assert.ok(dbUser.password_hash.startsWith("$argon2id$"));

    // Unauthenticated & invalid JWT -> 401
    assert.equal((await fetch(`${ctx.baseUrl}/files`)).status, 401);
    assert.equal(
      (
        await fetch(`${ctx.baseUrl}/files`, {
          headers: { Authorization: "Bearer invalid.jwt.token" },
        })
      ).status,
      401
    );

    // 5 failed login attempts lock the account
    for (let i = 1; i <= 4; i++) {
      const failRes = await fetch(`${ctx.baseUrl}/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: "alice@example.com",
          password: "wrong-password",
        }),
      });
      assert.equal(failRes.status, 401);
    }

    const fifthFail = await fetch(`${ctx.baseUrl}/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "alice@example.com",
        password: "wrong-password",
      }),
    });
    assert.equal(fifthFail.status, 429);

    // Even correct password is blocked while locked
    const lockedRes = await fetch(`${ctx.baseUrl}/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "alice@example.com",
        password: "StrongPassword123!",
      }),
    });
    assert.equal(lockedRes.status, 429);
  } finally {
    ctx.cleanup();
  }
});

test("RBAC & Ownership prevent cross-user private access and trust only verified JWT identity", async () => {
  const ctx = await setupTestServer();
  try {
    const alice = await ctx.authService.register({
      name: "Alice",
      email: "alice@example.com",
      password: "Password123!",
    });
    const bob = await ctx.authService.register({
      name: "Bob",
      email: "bob@example.com",
      password: "Password123!",
    });
    const viewerReg = await ctx.authService.register({
      name: "Viewer",
      email: "viewer@example.com",
      password: "Password123!",
    });

    // Promote a separate user to admin in DB and verify admin can assign viewer role
    const adminReg = await ctx.authService.register({
      name: "Admin",
      email: "admin@example.com",
      password: "Password123!",
    });
    const adminRole = ctx.db.prepare("SELECT id FROM roles WHERE name = 'admin'").get();
    ctx.db.prepare("UPDATE users SET role_id = ? WHERE id = ?").run(
      adminRole.id,
      adminReg.user.id
    );

    const roleUpdateRes = await fetch(
      `${ctx.baseUrl}/auth/users/${viewerReg.user.id}/role`,
      {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminReg.token}`,
        },
        body: JSON.stringify({ role: "viewer" }),
      }
    );
    assert.equal(roleUpdateRes.status, 200);

    // Bob cannot call admin endpoint
    assert.equal(
      (
        await fetch(`${ctx.baseUrl}/auth/users`, {
          headers: { Authorization: `Bearer ${bob.token}` },
        })
      ).status,
      403
    );

    // Viewer cannot upload -> 403
    const viewerForm = new FormData();
    viewerForm.append("file", new Blob(["nope"]), "nope.txt");
    const viewerUp = await fetch(`${ctx.baseUrl}/files/upload`, {
      method: "POST",
      headers: { Authorization: `Bearer ${viewerReg.token}` },
      body: viewerForm,
    });
    assert.equal(viewerUp.status, 403);

    // Alice uploads a private file (even if spoofed user_id is sent in form)
    const aliceForm = new FormData();
    aliceForm.append("user_id", String(bob.user.id));
    aliceForm.append("storage_type", "offline");
    aliceForm.append("file", new Blob(["alice secret text"]), "secret.txt");
    const upRes = await fetch(`${ctx.baseUrl}/files/upload`, {
      method: "POST",
      headers: { Authorization: `Bearer ${alice.token}` },
      body: aliceForm,
    });
    assert.equal(upRes.status, 201);
    const upBody = await upRes.json();
    assert.equal(upBody.file.user_id, alice.user.id);

    // Bob cannot see, download, or delete Alice's private file
    const bobList = await (
      await fetch(`${ctx.baseUrl}/files`, {
        headers: { Authorization: `Bearer ${bob.token}` },
      })
    ).json();
    assert.equal(bobList.some((f) => f.id === upBody.id), false);

    assert.equal(
      (
        await fetch(`${ctx.baseUrl}/files/${upBody.id}/download`, {
          headers: { Authorization: `Bearer ${bob.token}` },
        })
      ).status,
      403
    );
    assert.equal(
      (
        await fetch(`${ctx.baseUrl}/files/${upBody.id}`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${bob.token}` },
        })
      ).status,
      403
    );
  } finally {
    ctx.cleanup();
  }
});

test("Encryption (AES-256-GCM) and lossless compression round-trip, tamper detection, and key rotation", async () => {
  const ctx = await setupTestServer();
  try {
    const alice = await ctx.authService.register({
      name: "Alice",
      email: "alice@example.com",
      password: "Password123!",
    });

    // 1. Compressible repetitive text -> compressed + encrypted
    const repeatedText = "Confidential storage line 1234567890.\n".repeat(100);
    const textForm = new FormData();
    textForm.append("storage_type", "offline");
    textForm.append(
      "file",
      new Blob([repeatedText], { type: "text/plain" }),
      "notes.txt"
    );

    const upRes = await fetch(`${ctx.baseUrl}/files/upload`, {
      method: "POST",
      headers: { Authorization: `Bearer ${alice.token}` },
      body: textForm,
    });
    assert.equal(upRes.status, 201);
    const upData = await upRes.json();
    assert.equal(upData.file.encryption_status, "encrypted");
    assert.equal(upData.file.compression_status, "compressed");
    assert.equal(upData.file.compression_algorithm, "gzip");
    assert.ok(upData.file.compressed_size < upData.file.size);

    // Physical file on disk must be encrypted (not containing plaintext)
    const dbRow = ctx.db.prepare("SELECT * FROM files WHERE id = ?").get(upData.id);
    const diskPath = path.join(ctx.rootDir, dbRow.storage_key);
    const rawBytes = fs.readFileSync(diskPath);
    assert.equal(rawBytes.includes(Buffer.from("Confidential storage")), false);

    // Download decrypts, decompresses, verifies SHA-256, and returns exact plaintext
    const dlRes = await fetch(`${ctx.baseUrl}/files/${upData.id}/download`, {
      headers: { Authorization: `Bearer ${alice.token}` },
    });
    assert.equal(dlRes.status, 200);
    assert.equal(await dlRes.text(), repeatedText);

    // Tampering 1 byte of ciphertext on disk causes integrity failure on download
    rawBytes[0] = rawBytes[0] ^ 0xff;
    fs.writeFileSync(diskPath, rawBytes);
    const tamperedDl = await fetch(`${ctx.baseUrl}/files/${upData.id}/download`, {
      headers: { Authorization: `Bearer ${alice.token}` },
    });
    assert.equal(tamperedDl.status, 500);

    // 2. Incompressible high-entropy payload (.jpg) skips compression, still encrypted
    const randomJpg = crypto.randomBytes(2048);
    const jpgForm = new FormData();
    jpgForm.append("storage_type", "online");
    jpgForm.append(
      "file",
      new Blob([randomJpg], { type: "image/jpeg" }),
      "photo.jpg"
    );
    const jpgUp = await fetch(`${ctx.baseUrl}/files/upload`, {
      method: "POST",
      headers: { Authorization: `Bearer ${alice.token}` },
      body: jpgForm,
    });
    assert.equal(jpgUp.status, 201);
    const jpgData = await jpgUp.json();
    assert.equal(jpgData.file.encryption_status, "encrypted");
    assert.equal(jpgData.file.compression_status, "none");

    const jpgDl = await fetch(`${ctx.baseUrl}/files/${jpgData.id}/download`, {
      headers: { Authorization: `Bearer ${alice.token}` },
    });
    assert.equal(jpgDl.status, 200);
    assert.deepEqual(Buffer.from(await jpgDl.arrayBuffer()), randomJpg);

    // 3. Key rotation unit check (decrypt file wrapped with retired KEK)
    const oldKey = crypto.randomBytes(32).toString("hex");
    const newKey = crypto.randomBytes(32).toString("hex");
    const encV0 = new EncryptionService({ activeKeyId: "kek-v0", masterKey: oldKey });
    const encV1 = new EncryptionService({
      activeKeyId: "kek-v1",
      masterKey: newKey,
      retiredKeys: { "kek-v0": oldKey },
    });

    const pPlain = path.join(ctx.tmp, "rot-in.txt");
    const pEnc = path.join(ctx.tmp, "rot-out.enc");
    const pDec = path.join(ctx.tmp, "rot-dec.txt");
    fs.writeFileSync(pPlain, "key rotation payload");
    const encMeta = await encV0.encryptFile({ sourcePath: pPlain, destPath: pEnc });
    const rotated = encV1.rotateWrappedDek({
      keyId: encMeta.keyId,
      wrappedDek: encMeta.wrappedDek,
    });
    assert.equal(rotated.keyId, "kek-v1");
    await encV1.decryptFile({
      sourcePath: pEnc,
      destPath: pDec,
      keyId: rotated.keyId,
      iv: encMeta.iv,
      tag: encMeta.tag,
      wrappedDek: rotated.wrappedDek,
    });
    assert.equal(fs.readFileSync(pDec, "utf8"), "key rotation payload");
  } finally {
    ctx.cleanup();
  }
});

test("Upload policies enforce MIME blocking, quotas, and rate limiting", async () => {
  const ctx = await setupTestServer({
    rateLimits: { apiMaxPerMin: 100, uploadMaxPerMin: 2, loginMaxPerMin: 100 },
  });
  try {
    const alice = await ctx.authService.register({
      name: "Alice",
      email: "alice@example.com",
      password: "Password123!",
    });

    // Set tiny quota (50 bytes) for Alice
    ctx.db
      .prepare("UPDATE users SET storage_quota_bytes = 50 WHERE id = ?")
      .run(alice.user.id);

    // Blocked MIME/extension (.html) -> 400 (consumes upload rate slot 1)
    const htmlForm = new FormData();
    htmlForm.append(
      "file",
      new Blob(["<script>alert(1)</script>"], { type: "text/html" }),
      "evil.html"
    );
    const blockedRes = await fetch(`${ctx.baseUrl}/files/upload`, {
      method: "POST",
      headers: { Authorization: `Bearer ${alice.token}` },
      body: htmlForm,
    });
    assert.equal(blockedRes.status, 400);

    // Quota exceeded (100 bytes > 50 bytes) -> 413 (consumes upload rate slot 2)
    const bigForm = new FormData();
    bigForm.append("file", new Blob(["A".repeat(100)]), "toobig.txt");
    const quotaRes = await fetch(`${ctx.baseUrl}/files/upload`, {
      method: "POST",
      headers: { Authorization: `Bearer ${alice.token}` },
      body: bigForm,
    });
    assert.equal(quotaRes.status, 413);

    // 3rd upload request within minute hits upload rate limit -> 429
    const rateForm = new FormData();
    rateForm.append("file", new Blob(["ok"]), "small.txt");
    const rateRes = await fetch(`${ctx.baseUrl}/files/upload`, {
      method: "POST",
      headers: { Authorization: `Bearer ${alice.token}` },
      body: rateForm,
    });
    assert.equal(rateRes.status, 429);
  } finally {
    ctx.cleanup();
  }
});

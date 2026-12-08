const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { Readable } = require("node:stream");
const { S3Client } = require("@aws-sdk/client-s3");

const { createDatabase } = require("../db/migrator");
const LocalStorageProvider = require("../storage/LocalStorageProvider");
const S3StorageProvider = require("../storage/S3StorageProvider");
const { createApp } = require("../app");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createMockS3Client() {
  const objects = new Map();
  const multiparts = new Map();
  let mpSeq = 0;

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
    if (name === "CreateMultipartUploadCommand") {
      const uploadId = `mp-${++mpSeq}`;
      multiparts.set(uploadId, {
        key: input.Key,
        contentType: input.ContentType,
        parts: new Map(),
      });
      return { UploadId: uploadId };
    }
    if (name === "UploadPartCommand") {
      const mp = multiparts.get(input.UploadId);
      const buf = Buffer.isBuffer(input.Body)
        ? input.Body
        : Buffer.from(input.Body);
      const etag = `"p-${input.PartNumber}-${buf.length}"`;
      mp.parts.set(input.PartNumber, { buf, etag });
      return { ETag: etag };
    }
    if (name === "CompleteMultipartUploadCommand") {
      const mp = multiparts.get(input.UploadId);
      const full = Buffer.concat(
        input.MultipartUpload.Parts
          .slice()
          .sort((a, b) => a.PartNumber - b.PartNumber)
          .map((p) => mp.parts.get(p.PartNumber).buf)
      );
      objects.set(input.Key, {
        body: full,
        contentType: mp.contentType || "application/octet-stream",
        etag: `"mp-${full.length}"`,
      });
      multiparts.delete(input.UploadId);
      return { ETag: `"mp-${full.length}"` };
    }
    if (name === "AbortMultipartUploadCommand") {
      multiparts.delete(input.UploadId);
      return {};
    }
    throw new Error(`Unsupported mock S3 command: ${name}`);
  };
  return client;
}

async function setupPhase4Server(options = {}) {
  const tmp = makeTempDir("phase4-");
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
    multipartThresholdBytes: options.multipartThresholdBytes ?? 5 * 1024 * 1024,
  });

  const bundle = createApp({
    db,
    localProvider,
    s3Provider,
    masterKey: crypto.randomBytes(32).toString("hex"),
    jwtSecret: crypto.randomBytes(32).toString("hex"),
    rateLimits: { apiMaxPerMin: 500, uploadMaxPerMin: 200, loginMaxPerMin: 100 },
    maxConcurrentUploadsPerUser: options.maxConcurrentUploadsPerUser ?? 3,
    maxFileSizeBytes: options.maxFileSizeBytes ?? 20 * 1024 * 1024,
    uploadTimeoutMs: options.uploadTimeoutMs ?? 30_000,
  });

  const server = await new Promise((resolve) => {
    const s = bundle.app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}/api`;

  return {
    ...bundle,
    port,
    baseUrl,
    async cleanup() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      db.close();
      await new Promise((r) => setTimeout(r, 50));
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    },
  };
}

test("Concurrent HTTP uploads across multiple users, large file pipeline, and quota reclamation", async () => {
  const ctx = await setupPhase4Server({ multipartThresholdBytes: 5 * 1024 * 1024 });
  try {
    const [shubham, user2, darsh] = await Promise.all([
      ctx.authService.register({
        name: "Shubham",
        email: "shubham@example.com",
        password: "Password123!",
      }),
      ctx.authService.register({
        name: "User 2",
        email: "user2@example.com",
        password: "Password123!",
      }),
      ctx.authService.register({
        name: "Darsh",
        email: "darsh@example.com",
        password: "Password123!",
      }),
    ]);

    // Concurrent multi-user HTTP uploads with identical and distinct filenames
    const jobs = [
      { actor: shubham, name: "resume.pdf", body: "shubham-pdf-1", type: "offline" },
      { actor: user2, name: "resume.pdf", body: "user2-pdf-2", type: "offline" },
      { actor: darsh, name: "photo.png", body: "darsh-png-3", type: "online" },
      { actor: user2, name: "report.xlsx", body: "user2-xlsx-4", type: "online" },
    ];

    const responses = await Promise.all(
      jobs.map(async (job) => {
        const form = new FormData();
        form.append("storage_type", job.type);
        form.append("file", new Blob([job.body]), job.name);
        const res = await fetch(`${ctx.baseUrl}/files/upload`, {
          method: "POST",
          headers: { Authorization: `Bearer ${job.actor.token}` },
          body: form,
        });
        assert.equal(res.status, 201);
        return res.json();
      })
    );

    const keys = ctx.db.prepare("SELECT storage_key FROM files").all().map((r) => r.storage_key);
    assert.equal(new Set(keys).size, 4);

    for (const [idx, res] of responses.entries()) {
      const dl = await fetch(`${ctx.baseUrl}/files/${res.id}/download`, {
        headers: { Authorization: `Bearer ${jobs[idx].actor.token}` },
      });
      assert.equal(dl.status, 200);
      assert.equal(await dl.text(), jobs[idx].body);
    }

    // Large file (6 MB) through full compression + AES-256-GCM + S3 multipart upload
    const largeBuffer = Buffer.alloc(6 * 1024 * 1024, 75);
    const largeForm = new FormData();
    largeForm.append("storage_type", "online");
    largeForm.append(
      "file",
      new Blob([largeBuffer], { type: "application/octet-stream" }),
      "large.bin"
    );
    const largeRes = await fetch(`${ctx.baseUrl}/files/upload`, {
      method: "POST",
      headers: { Authorization: `Bearer ${shubham.token}` },
      body: largeForm,
    });
    assert.equal(largeRes.status, 201);
    const largeBody = await largeRes.json();

    const largeDl = await fetch(`${ctx.baseUrl}/files/${largeBody.id}/download`, {
      headers: { Authorization: `Bearer ${shubham.token}` },
    });
    assert.equal(largeDl.status, 200);
    assert.equal((await largeDl.arrayBuffer()).byteLength, largeBuffer.length);

    // Quota reclamation on delete: set tight quota on Darsh and verify delete frees space
    ctx.db
      .prepare("UPDATE users SET storage_quota_bytes = 25 WHERE id = ?")
      .run(darsh.user.id);

    const failQuotaForm = new FormData();
    failQuotaForm.append("file", new Blob(["A".repeat(20)]), "over.txt");
    assert.equal(
      (
        await fetch(`${ctx.baseUrl}/files/upload`, {
          method: "POST",
          headers: { Authorization: `Bearer ${darsh.token}` },
          body: failQuotaForm,
        })
      ).status,
      413
    );

    // Delete Darsh's earlier 11-byte file -> frees quota -> 20-byte upload succeeds
    const darshFileId = responses[2].id;
    assert.equal(
      (
        await fetch(`${ctx.baseUrl}/files/${darshFileId}`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${darsh.token}` },
        })
      ).status,
      200
    );

    const okQuotaForm = new FormData();
    okQuotaForm.append("file", new Blob(["A".repeat(20)]), "fits.txt");
    assert.equal(
      (
        await fetch(`${ctx.baseUrl}/files/upload`, {
          method: "POST",
          headers: { Authorization: `Bearer ${darsh.token}` },
          body: okQuotaForm,
        })
      ).status,
      201
    );
  } finally {
    await ctx.cleanup();
  }
});

test("Concurrent per-user upload cap and upload timeout enforce 429 and 408", async () => {
  const ctx = await setupPhase4Server({
    maxConcurrentUploadsPerUser: 1,
    uploadTimeoutMs: 120,
  });

  try {
    const alice = await ctx.authService.register({
      name: "Alice",
      email: "alice@example.com",
      password: "Password123!",
    });

    // Hold 1 slow HTTP upload open while firing a 2nd upload -> 2nd hits 429
    const slowUploadResult = await new Promise((resolve, reject) => {
      const boundary = "----SlowBoundary";
      const req = http.request(
        {
          host: "127.0.0.1",
          port: ctx.port,
          path: "/api/files/upload",
          method: "POST",
          headers: {
            Authorization: `Bearer ${alice.token}`,
            "Content-Type": `multipart/form-data; boundary=${boundary}`,
            "Transfer-Encoding": "chunked",
          },
        },
        (res) => {
          let body = "";
          res.on("data", (d) => (body += d));
          res.on("end", () => resolve({ status: res.statusCode, body }));
        }
      );

      req.on("error", (err) => {
        // Ignore ECONNRESET after server sends 408 timeout
        if (err.code === "ECONNRESET") return;
        reject(err);
      });

      // Write partial multipart header and pause so request remains in-flight
      req.write(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="slow.txt"\r\nContent-Type: text/plain\r\n\r\npartial`
      );

      setTimeout(async () => {
        try {
          const secondForm = new FormData();
          secondForm.append("file", new Blob(["fast"]), "fast.txt");
          const secondRes = await fetch(`${ctx.baseUrl}/files/upload`, {
            method: "POST",
            headers: { Authorization: `Bearer ${alice.token}` },
            body: secondForm,
          });
          assert.equal(secondRes.status, 429);
        } catch (err) {
          reject(err);
        }
      }, 30);
    });

    assert.equal(slowUploadResult.status, 408);
    assert.match(slowUploadResult.body, /UPLOAD_TIMEOUT/);
  } finally {
    await ctx.cleanup();
  }
});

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

async function setupPhase3Server() {
  const tmp = makeTempDir("phase3-");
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

  const bundle = createApp({
    db,
    localProvider,
    s3Provider,
    masterKey: crypto.randomBytes(32).toString("hex"),
    jwtSecret: crypto.randomBytes(32).toString("hex"),
    rateLimits: { apiMaxPerMin: 500, uploadMaxPerMin: 100, loginMaxPerMin: 100 },
  });

  const server = await new Promise((resolve) => {
    const s = bundle.app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}/api`;

  return {
    ...bundle,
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

test("Visibility and link sharing enforce token hashing, permissions, password, maxDownloads, expiry, and revocation", async () => {
  const ctx = await setupPhase3Server();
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

    const form = new FormData();
    form.append("storage_type", "offline");
    form.append("visibility", "private");
    form.append("file", new Blob(["shared payload data"]), "report.txt");
    const upRes = await fetch(`${ctx.baseUrl}/files/upload`, {
      method: "POST",
      headers: { Authorization: `Bearer ${alice.token}` },
      body: form,
    });
    const fileId = (await upRes.json()).id;

    // Anonymous download of private file fails
    assert.equal((await fetch(`${ctx.baseUrl}/files/${fileId}/download`)).status, 403);

    // Toggle to public -> anonymous download works
    const visPublic = await fetch(`${ctx.baseUrl}/files/${fileId}/visibility`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.token}`,
      },
      body: JSON.stringify({ visibility: "public" }),
    });
    assert.equal(visPublic.status, 200);
    const anonDl = await fetch(`${ctx.baseUrl}/files/${fileId}/download`);
    assert.equal(anonDl.status, 200);
    assert.equal(await anonDl.text(), "shared payload data");

    // Set back to private, then create password + maxDownloads=1 link (auto sets link-only)
    await fetch(`${ctx.baseUrl}/files/${fileId}/visibility`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.token}`,
      },
      body: JSON.stringify({ visibility: "private" }),
    });

    const shareRes = await fetch(`${ctx.baseUrl}/files/${fileId}/shares`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.token}`,
      },
      body: JSON.stringify({
        shareType: "link",
        permission: "download",
        password: "secret-pin",
        maxDownloads: 1,
        expiresInHours: 1,
      }),
    });
    assert.equal(shareRes.status, 201);
    const shareBody = await shareRes.json();
    assert.ok(shareBody.token);

    // Raw token must NOT be stored in DB
    const rawHashInDb = ctx.db
      .prepare("SELECT token_hash FROM file_shares WHERE id = ?")
      .get(shareBody.share.id).token_hash;
    assert.notEqual(rawHashInDb, shareBody.token);

    // Missing/wrong password -> 401
    assert.equal((await fetch(`${ctx.baseUrl}/shares/${shareBody.token}`)).status, 401);
    assert.equal(
      (
        await fetch(`${ctx.baseUrl}/shares/${shareBody.token}`, {
          headers: { "x-share-password": "wrong" },
        })
      ).status,
      401
    );

    // Correct password view & 1st download succeed
    const viewOk = await fetch(`${ctx.baseUrl}/shares/${shareBody.token}`, {
      headers: { "x-share-password": "secret-pin" },
    });
    assert.equal(viewOk.status, 200);

    const dl1 = await fetch(`${ctx.baseUrl}/shares/${shareBody.token}/download`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "secret-pin" }),
    });
    assert.equal(dl1.status, 200);
    assert.equal(await dl1.text(), "shared payload data");

    // 2nd download exceeds maxDownloads=1 -> 403
    const dl2 = await fetch(`${ctx.baseUrl}/shares/${shareBody.token}/download`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "secret-pin" }),
    });
    assert.equal(dl2.status, 403);

    // View-only share link cannot download
    const viewOnlyRes = await fetch(`${ctx.baseUrl}/files/${fileId}/shares`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.token}`,
      },
      body: JSON.stringify({ shareType: "link", permission: "view" }),
    });
    const viewOnlyToken = (await viewOnlyRes.json()).token;
    assert.equal(
      (await fetch(`${ctx.baseUrl}/shares/${viewOnlyToken}/download`)).status,
      403
    );

    // Expired link fails
    const expiredRes = await fetch(`${ctx.baseUrl}/files/${fileId}/shares`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.token}`,
      },
      body: JSON.stringify({
        shareType: "link",
        permission: "download",
        expiresAt: "2000-01-01T00:00:00.000Z",
      }),
    });
    const expiredToken = (await expiredRes.json()).token;
    assert.equal((await fetch(`${ctx.baseUrl}/shares/${expiredToken}`)).status, 403);

    // Revoking active share link blocks future access
    const revokeRes = await fetch(
      `${ctx.baseUrl}/files/${fileId}/shares/${shareBody.share.id}`,
      {
        method: "DELETE",
        headers: { Authorization: `Bearer ${alice.token}` },
      }
    );
    assert.equal(revokeRes.status, 200);
    assert.equal(
      (
        await fetch(`${ctx.baseUrl}/shares/${shareBody.token}`, {
          headers: { "x-share-password": "secret-pin" },
        })
      ).status,
      403
    );

    // Share with registered user Bob (view-only -> lists file, download blocked; download share -> succeeds)
    const userShareRes = await fetch(`${ctx.baseUrl}/files/${fileId}/shares`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.token}`,
      },
      body: JSON.stringify({
        shareType: "user",
        sharedWithEmail: "bob@example.com",
        permission: "view",
      }),
    });
    assert.equal(userShareRes.status, 201);

    const bobFiles = await (
      await fetch(`${ctx.baseUrl}/files`, {
        headers: { Authorization: `Bearer ${bob.token}` },
      })
    ).json();
    assert.ok(bobFiles.some((f) => f.id === fileId));
    assert.equal(
      (
        await fetch(`${ctx.baseUrl}/files/${fileId}/download`, {
          headers: { Authorization: `Bearer ${bob.token}` },
        })
      ).status,
      403
    );
  } finally {
    await ctx.cleanup();
  }
});

test("File versioning preserves previous versions, supports downloading history, and restores cleanly", async () => {
  const ctx = await setupPhase3Server();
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

    // Version 1
    const v1Form = new FormData();
    v1Form.append("storage_type", "online");
    v1Form.append("file", new Blob(["version-one-content"]), "spec.txt");
    const v1Res = await fetch(`${ctx.baseUrl}/files/upload`, {
      method: "POST",
      headers: { Authorization: `Bearer ${alice.token}` },
      body: v1Form,
    });
    assert.equal(v1Res.status, 201);
    const fileId = (await v1Res.json()).id;

    // Non-owner Bob cannot upload new version
    const bobVerForm = new FormData();
    bobVerForm.append("file", new Blob(["hijack"]), "spec.txt");
    assert.equal(
      (
        await fetch(`${ctx.baseUrl}/files/${fileId}/versions`, {
          method: "POST",
          headers: { Authorization: `Bearer ${bob.token}` },
          body: bobVerForm,
        })
      ).status,
      403
    );

    // Version 2
    const v2Form = new FormData();
    v2Form.append("storage_type", "online");
    v2Form.append("file", new Blob(["version-two-updated"]), "spec.txt");
    const v2Res = await fetch(`${ctx.baseUrl}/files/${fileId}/versions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${alice.token}` },
      body: v2Form,
    });
    assert.equal(v2Res.status, 201);
    assert.equal((await v2Res.json()).file.current_version, 2);

    // Version list shows both v2 and v1
    const versionsList = await (
      await fetch(`${ctx.baseUrl}/files/${fileId}/versions`, {
        headers: { Authorization: `Bearer ${alice.token}` },
      })
    ).json();
    assert.equal(versionsList.versions.length, 2);

    // Previous version 1 and latest version 2 both download accurately
    assert.equal(
      await (
        await fetch(`${ctx.baseUrl}/files/${fileId}/versions/1/download`, {
          headers: { Authorization: `Bearer ${alice.token}` },
        })
      ).text(),
      "version-one-content"
    );
    assert.equal(
      await (
        await fetch(`${ctx.baseUrl}/files/${fileId}/download`, {
          headers: { Authorization: `Bearer ${alice.token}` },
        })
      ).text(),
      "version-two-updated"
    );

    // Restore Version 1 -> creates Version 3 with Version 1 content
    const restoreRes = await fetch(
      `${ctx.baseUrl}/files/${fileId}/versions/1/restore`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${alice.token}` },
      }
    );
    assert.equal(restoreRes.status, 201);
    const restoreBody = await restoreRes.json();
    assert.equal(restoreBody.restoredVersion, 3);
    assert.equal(restoreBody.file.current_version, 3);

    assert.equal(
      await (
        await fetch(`${ctx.baseUrl}/files/${fileId}/download`, {
          headers: { Authorization: `Bearer ${alice.token}` },
        })
      ).text(),
      "version-one-content"
    );
  } finally {
    await ctx.cleanup();
  }
});

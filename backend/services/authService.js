const argon2 = require("argon2");
const jwt = require("jsonwebtoken");
const {
  AuthenticationError,
  ForbiddenError,
  RateLimitError,
  StorageNotFoundError,
  StorageValidationError,
} = require("../storage/errors");

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

class AuthService {
  constructor({
    db,
    jwtSecret = process.env.JWT_SECRET,
    jwtExpiresIn = process.env.JWT_EXPIRES_IN || "12h",
    maxFailedAttempts = Number(process.env.MAX_FAILED_LOGIN_ATTEMPTS || 5),
    lockoutDurationMs = Number(process.env.LOGIN_LOCKOUT_MS || 15 * 60 * 1000),
  }) {
    this.db = db;
    this.jwtSecret = jwtSecret;
    this.jwtExpiresIn = jwtExpiresIn;
    this.maxFailedAttempts = maxFailedAttempts;
    this.lockoutDurationMs = lockoutDurationMs;
  }

  getSigningSecret() {
    const secret = this.jwtSecret || process.env.JWT_SECRET;
    if (!secret || secret.length < 16) {
      throw new Error("JWT_SECRET must be configured with at least 16 characters");
    }
    return secret;
  }

  sanitizeUser(row) {
    if (!row) return null;
    return {
      id: row.id,
      name: row.name,
      email: row.email,
      role: row.role_name,
      storage_quota_bytes: row.storage_quota_bytes,
      used_storage_bytes: row.used_storage_bytes,
      created_at: row.created_at,
    };
  }

  signToken(user) {
    return jwt.sign(
      {
        sub: String(user.id),
        email: user.email,
        role: user.role_name,
      },
      this.getSigningSecret(),
      { expiresIn: this.jwtExpiresIn }
    );
  }

  getUserWithRoleById(userId) {
    return this.db.prepare(`
      SELECT u.*, r.name AS role_name
      FROM users u
      JOIN roles r ON r.id = u.role_id
      WHERE u.id = ?
    `).get(Number(userId));
  }

  getUserWithRoleByEmail(email) {
    return this.db.prepare(`
      SELECT u.*, r.name AS role_name
      FROM users u
      JOIN roles r ON r.id = u.role_id
      WHERE LOWER(u.email) = LOWER(?)
    `).get(String(email || "").trim());
  }

  writeAuditLog({ userId = null, action, status, details = null }) {
    this.db.prepare(`
      INSERT INTO audit_logs (user_id, action, status, details)
      VALUES (?, ?, ?, ?)
    `).run(userId, action, status, details);
  }

  async register({ name, email, password }) {
    const cleanName = String(name || "").trim();
    const cleanEmail = String(email || "").trim().toLowerCase();
    const rawPassword = String(password || "");

    if (cleanName.length < 2 || cleanName.length > 100) {
      throw new StorageValidationError("Name must be between 2 and 100 characters");
    }
    if (!EMAIL_REGEX.test(cleanEmail)) {
      throw new StorageValidationError("Valid email address is required");
    }
    if (rawPassword.length < 8) {
      throw new StorageValidationError("Password must be at least 8 characters long");
    }

    const existing = this.getUserWithRoleByEmail(cleanEmail);
    if (existing) {
      throw new StorageValidationError("An account with this email already exists");
    }

    const ownerRole = this.db
      .prepare("SELECT id FROM roles WHERE name = 'owner'")
      .get();
    if (!ownerRole) {
      throw new Error("Default 'owner' role is missing");
    }

    const passwordHash = await argon2.hash(rawPassword, {
      type: argon2.argon2id,
    });

    const result = this.db.prepare(`
      INSERT INTO users (name, email, password_hash, role_id)
      VALUES (?, ?, ?, ?)
    `).run(cleanName, cleanEmail, passwordHash, ownerRole.id);

    const user = this.getUserWithRoleById(result.lastInsertRowid);
    this.writeAuditLog({
      userId: user.id,
      action: "REGISTER",
      status: "SUCCESS",
      details: cleanEmail,
    });

    return {
      token: this.signToken(user),
      user: this.sanitizeUser(user),
    };
  }

  async login({ email, password }) {
    const cleanEmail = String(email || "").trim().toLowerCase();
    const rawPassword = String(password || "");

    if (!cleanEmail || !rawPassword) {
      throw new StorageValidationError("Email and password are required");
    }

    const user = this.getUserWithRoleByEmail(cleanEmail);
    if (!user || user.password_hash === "!MIGRATED_LOCKED!") {
      this.writeAuditLog({
        action: "LOGIN",
        status: "FAILED",
        details: `Unknown or locked account: ${cleanEmail}`,
      });
      throw new AuthenticationError("Invalid email or password");
    }

    if (user.locked_until && new Date(user.locked_until).getTime() > Date.now()) {
      this.writeAuditLog({
        userId: user.id,
        action: "LOGIN",
        status: "BLOCKED",
        details: "Account temporarily locked due to failed attempts",
      });
      throw new RateLimitError(
        "Account temporarily locked due to too many failed login attempts. Try again later.",
        429
      );
    }

    const valid = await argon2.verify(user.password_hash, rawPassword);
    if (!valid) {
      const nextAttempts = user.failed_login_attempts + 1;
      const shouldLock = nextAttempts >= this.maxFailedAttempts;
      const lockedUntil = shouldLock
        ? new Date(Date.now() + this.lockoutDurationMs).toISOString()
        : null;

      this.db.prepare(`
        UPDATE users
        SET failed_login_attempts = ?, locked_until = ?
        WHERE id = ?
      `).run(nextAttempts, lockedUntil, user.id);

      this.writeAuditLog({
        userId: user.id,
        action: "LOGIN",
        status: shouldLock ? "LOCKED" : "FAILED",
        details: `Failed attempts: ${nextAttempts}`,
      });

      if (shouldLock) {
        throw new RateLimitError(
          "Too many failed login attempts. Account temporarily locked.",
          429
        );
      }
      throw new AuthenticationError("Invalid email or password");
    }

    this.db.prepare(`
      UPDATE users
      SET failed_login_attempts = 0, locked_until = NULL
      WHERE id = ?
    `).run(user.id);

    this.writeAuditLog({
      userId: user.id,
      action: "LOGIN",
      status: "SUCCESS",
    });

    return {
      token: this.signToken(user),
      user: this.sanitizeUser(user),
    };
  }

  verifyToken(token) {
    let payload;
    try {
      payload = jwt.verify(token, this.getSigningSecret());
    } catch {
      throw new AuthenticationError("Invalid or expired authentication token");
    }

    const user = this.getUserWithRoleById(payload.sub);
    if (!user || user.password_hash === "!MIGRATED_LOCKED!") {
      throw new AuthenticationError("Authenticated user no longer exists");
    }
    return this.sanitizeUser(user);
  }

  getProfile(userId) {
    const user = this.getUserWithRoleById(userId);
    if (!user) {
      throw new StorageNotFoundError("User not found");
    }
    return this.sanitizeUser(user);
  }

  listUsers() {
    const rows = this.db.prepare(`
      SELECT u.*, r.name AS role_name
      FROM users u
      JOIN roles r ON r.id = u.role_id
      ORDER BY u.id ASC
    `).all();
    return rows.map((row) => this.sanitizeUser(row));
  }

  updateUserRole({ actorUserId, targetUserId, roleName }) {
    const role = this.db
      .prepare("SELECT * FROM roles WHERE name = ?")
      .get(String(roleName || "").trim().toLowerCase());
    if (!role) {
      throw new StorageValidationError("Invalid role specified");
    }

    const target = this.getUserWithRoleById(targetUserId);
    if (!target) {
      throw new StorageNotFoundError("Target user not found");
    }
    if (Number(actorUserId) === Number(targetUserId) && role.name !== "admin") {
      throw new ForbiddenError("Admins cannot demote themselves");
    }

    this.db.prepare("UPDATE users SET role_id = ? WHERE id = ?").run(
      role.id,
      Number(targetUserId)
    );

    this.writeAuditLog({
      userId: actorUserId,
      action: "ROLE_UPDATE",
      status: "SUCCESS",
      details: JSON.stringify({ targetUserId: Number(targetUserId), role: role.name }),
    });

    return this.sanitizeUser(this.getUserWithRoleById(targetUserId));
  }
}

module.exports = AuthService;

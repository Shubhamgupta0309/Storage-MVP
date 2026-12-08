const { rateLimit, ipKeyGenerator } = require("express-rate-limit");
const { RateLimitError } = require("../storage/errors");

function createRateLimiters(options = {}) {
  const apiMax = Number(options.apiMaxPerMin ?? process.env.RATE_LIMIT_API_PER_MIN ?? 100);
  const uploadMax = Number(options.uploadMaxPerMin ?? process.env.RATE_LIMIT_UPLOAD_PER_MIN ?? 10);
  const loginMax = Number(options.loginMaxPerMin ?? process.env.RATE_LIMIT_LOGIN_PER_MIN ?? 15);
  const windowMs = Number(options.windowMs ?? 60 * 1000);

  const keyByUserOrIp = (req) => {
    if (req.user?.id) return `user:${req.user.id}`;
    return `ip:${ipKeyGenerator(req.ip || "127.0.0.1")}`;
  };

  const apiLimiter = rateLimit({
    windowMs,
    limit: apiMax,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    keyGenerator: keyByUserOrIp,
    handler: (req, res) => {
      res.status(429).json({
        error: "Too many API requests. Please slow down.",
        code: "RATE_LIMIT_EXCEEDED",
      });
    },
  });

  const uploadLimiter = rateLimit({
    windowMs,
    limit: uploadMax,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    keyGenerator: keyByUserOrIp,
    handler: (req, res) => {
      res.status(429).json({
        error: "Upload rate limit exceeded. Try again shortly.",
        code: "RATE_LIMIT_EXCEEDED",
      });
    },
  });

  const loginLimiter = rateLimit({
    windowMs,
    limit: loginMax,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    handler: (req, res) => {
      res.status(429).json({
        error: "Too many login attempts from this address. Try again later.",
        code: "RATE_LIMIT_EXCEEDED",
      });
    },
  });

  return { apiLimiter, uploadLimiter, loginLimiter };
}

class ConcurrentUploadTracker {
  constructor(maxPerUser = Number(process.env.MAX_CONCURRENT_UPLOADS_PER_USER || 3)) {
    this.maxPerUser = maxPerUser;
    this.active = new Map();
  }

  acquire(userId) {
    const key = String(userId);
    const current = this.active.get(key) || 0;
    if (current >= this.maxPerUser) {
      throw new RateLimitError(
        `Concurrent upload limit (${this.maxPerUser}) reached for user`
      );
    }
    this.active.set(key, current + 1);
  }

  release(userId) {
    const key = String(userId);
    const current = this.active.get(key) || 0;
    if (current <= 1) {
      this.active.delete(key);
    } else {
      this.active.set(key, current - 1);
    }
  }

  middleware() {
    return (req, res, next) => {
      const userId = req.user?.id;
      if (!userId) return next();

      try {
        this.acquire(userId);
      } catch (err) {
        return res.status(err.statusCode).json({ error: err.message, code: err.code });
      }

      let released = false;
      const releaseOnce = () => {
        if (!released) {
          released = true;
          this.release(userId);
        }
      };

      res.on("finish", releaseOnce);
      res.on("close", releaseOnce);
      return next();
    };
  }
}

module.exports = { createRateLimiters, ConcurrentUploadTracker };

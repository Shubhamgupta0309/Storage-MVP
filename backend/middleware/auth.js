const { AuthenticationError, ForbiddenError } = require("../storage/errors");

function extractBearerToken(req) {
  const header = req.get("authorization");
  if (!header) return null;
  const parts = header.split(" ");
  if (parts.length !== 2 || parts[0].toLowerCase() !== "bearer" || !parts[1]) {
    throw new AuthenticationError("Malformed Authorization header");
  }
  return parts[1].trim();
}

function createAuthMiddleware(authService) {
  function authenticateRequired(req, res, next) {
    try {
      const token = extractBearerToken(req);
      if (!token) {
        throw new AuthenticationError("Authentication token is required");
      }
      req.user = authService.verifyToken(token);
      return next();
    } catch (err) {
      const status = err.statusCode || 401;
      return res.status(status).json({ error: err.message, code: err.code });
    }
  }

  function authenticateOptional(req, res, next) {
    try {
      const token = extractBearerToken(req);
      req.user = token ? authService.verifyToken(token) : null;
      return next();
    } catch (err) {
      const status = err.statusCode || 401;
      return res.status(status).json({ error: err.message, code: err.code });
    }
  }

  function requireRole(...allowedRoles) {
    return (req, res, next) => {
      if (!req.user) {
        const err = new AuthenticationError("Authentication required");
        return res.status(err.statusCode).json({ error: err.message, code: err.code });
      }
      if (!allowedRoles.includes(req.user.role)) {
        const err = new ForbiddenError("Insufficient role permissions");
        return res.status(err.statusCode).json({ error: err.message, code: err.code });
      }
      return next();
    };
  }

  return {
    authenticateRequired,
    authenticateOptional,
    requireRole,
  };
}

module.exports = { createAuthMiddleware, extractBearerToken };

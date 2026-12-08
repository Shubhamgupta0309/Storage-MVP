const express = require("express");
const { StorageError } = require("../storage/errors");

function createAuthRoutes({ authService, authMiddleware, loginLimiter }) {
  const router = express.Router();

  function handleError(err, res) {
    if (err instanceof StorageError) {
      return res.status(err.statusCode).json({ error: err.message, code: err.code });
    }
    console.error("Auth route error:", err);
    return res.status(500).json({ error: "Internal server error" });
  }

  router.post("/register", async (req, res) => {
    try {
      const { name, email, password } = req.body || {};
      const result = await authService.register({ name, email, password });
      return res.status(201).json(result);
    } catch (err) {
      return handleError(err, res);
    }
  });

  const loginHandler = async (req, res) => {
    try {
      const { email, password } = req.body || {};
      const result = await authService.login({ email, password });
      return res.json(result);
    } catch (err) {
      return handleError(err, res);
    }
  };

  if (loginLimiter) {
    router.post("/login", loginLimiter, loginHandler);
  } else {
    router.post("/login", loginHandler);
  }

  router.get("/me", authMiddleware.authenticateRequired, (req, res) => {
    try {
      const user = authService.getProfile(req.user.id);
      return res.json({ user });
    } catch (err) {
      return handleError(err, res);
    }
  });

  router.get(
    "/users",
    authMiddleware.authenticateRequired,
    authMiddleware.requireRole("admin"),
    (req, res) => {
      try {
        return res.json({ users: authService.listUsers() });
      } catch (err) {
        return handleError(err, res);
      }
    }
  );

  router.patch(
    "/users/:id/role",
    authMiddleware.authenticateRequired,
    authMiddleware.requireRole("admin"),
    (req, res) => {
      try {
        const updated = authService.updateUserRole({
          actorUserId: req.user.id,
          targetUserId: Number(req.params.id),
          roleName: req.body?.role,
        });
        return res.json({ user: updated });
      } catch (err) {
        return handleError(err, res);
      }
    }
  );

  return router;
}

module.exports = { createAuthRoutes };

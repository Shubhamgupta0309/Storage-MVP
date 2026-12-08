const path = require("path");
const { createDatabase } = require("./db/migrator");

const dbPath = process.env.DB_PATH || path.join(__dirname, "storage.db");
const db = createDatabase(dbPath, {
  backupDir: path.join(__dirname, "backups"),
});

console.log("Database Connected");

module.exports = db;

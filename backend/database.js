const Database = require('better-sqlite3');
const path = require('path');

const db = new Database(path.join(__dirname, 'storage.db'));


db.exec(`
    CREATE TABLE IF NOT EXISTS files (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        original_name TEXT NOT NULL,
        filename TEXT NOT NULL,
        size INTEGER NOT NULL,
        storage_type TEXT NOT NULL DEFAULT 'offline',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
`);

console.log('Database Connected');

module.exports = db;
const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');

const dataDir = path.join(__dirname, 'data');
if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

const db = new Database(path.join(dataDir, 'game.db'));

db.pragma('journal_mode = WAL');

db.exec(`
CREATE TABLE IF NOT EXISTS words (
  id INTEGER PRIMARY KEY,
  word TEXT UNIQUE NOT NULL
);

CREATE TABLE IF NOT EXISTS images (
  id INTEGER PRIMARY KEY,
  filename TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS games (
  id TEXT PRIMARY KEY,
  state TEXT NOT NULL DEFAULT 'waiting',
  board TEXT NOT NULL,
  red_images TEXT NOT NULL,
  blue_images TEXT NOT NULL,
  red_score INTEGER DEFAULT 0,
  blue_score INTEGER DEFAULT 0,
  red_pass_used INTEGER DEFAULT 0,
  blue_pass_used INTEGER DEFAULT 0,
  red_exhausted INTEGER DEFAULT 0,
  blue_exhausted INTEGER DEFAULT 0,
  current_team TEXT DEFAULT 'red',
  active_target TEXT,
  selected_image_ids TEXT,
  phase TEXT DEFAULT 'clue_phase',
  created_at INTEGER
);
`);

module.exports = db;

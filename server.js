const path = require('path');
const fs = require('fs');
const express = require('express');
const http = require('http');
const multer = require('multer');
const { Server } = require('socket.io');
const db = require('./db');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, path.join(__dirname, 'assets', 'images')),
  filename: (req, file, cb) => cb(null, file.originalname)
});
const upload = multer({ storage, limits: { fileSize: 10 * 1024 * 1024 } });

app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));
app.use('/assets/images', express.static(path.join(__dirname, 'assets', 'images')));

app.get('/admin', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});

// ---------- REST API ----------

// Words
app.get('/api/words', (req, res) => {
  const rows = db.prepare('SELECT id, word FROM words ORDER BY word').all();
  res.json(rows);
});

app.post('/api/words', (req, res) => {
  const { word } = req.body;
  if (!word || typeof word !== 'string' || !word.trim()) {
    return res.status(400).json({ error: 'word is required' });
  }
  try {
    const info = db.prepare('INSERT INTO words (word) VALUES (?)').run(word.trim().toLowerCase());
    res.json({ id: info.lastInsertRowid, word: word.trim().toLowerCase() });
  } catch (err) {
    res.status(400).json({ error: 'word already exists or invalid' });
  }
});

app.delete('/api/words/:id', (req, res) => {
  db.prepare('DELETE FROM words WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

// Images
app.get('/api/images', (req, res) => {
  const rows = db.prepare('SELECT id, filename FROM images').all();
  res.json(rows.map(r => ({ id: r.id, filename: r.filename, url: '/assets/images/' + r.filename })));
});

app.post('/api/images', upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  const filename = req.file.filename;
  try {
    const info = db.prepare('INSERT OR IGNORE INTO images (filename) VALUES (?)').run(filename);
    res.json({ id: info.lastInsertRowid, filename, url: '/assets/images/' + filename });
  } catch (err) {
    res.status(400).json({ error: 'Could not save image record' });
  }
});

app.delete('/api/images/:id', (req, res) => {
  const row = db.prepare('SELECT filename FROM images WHERE id = ?').get(req.params.id);
  if (row) {
    const filePath = path.join(__dirname, 'assets', 'images', row.filename);
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  }
  db.prepare('DELETE FROM images WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

// Games
app.get('/api/games', (req, res) => {
  const rows = db.prepare(`
    SELECT id, state, red_score, blue_score, current_team, created_at
    FROM games ORDER BY created_at DESC
  `).all();
  res.json(rows);
});

// ---------- In-memory game runtime ----------

const ROLES = ['red_clue_giver', 'red_player', 'blue_clue_giver', 'blue_player'];

// gameId -> runtime game object
const games = new Map();

function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function generateGameId() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let id;
  do {
    id = '';
    for (let i = 0; i < 5; i++) id += chars[Math.floor(Math.random() * chars.length)];
  } while (games.has(id) || db.prepare('SELECT 1 FROM games WHERE id = ?').get(id));
  return id;
}

function pickBoardWords() {
  const all = db.prepare('SELECT word FROM words').all().map(r => r.word);
  const shuffled = shuffle(all);
  const chosen = shuffled.slice(0, 25);
  return chosen.map((word, pos) => ({ word, owner: null, pos }));
}

function pickGameImages() {
  const all = db.prepare('SELECT id FROM images').all().map(r => r.id);
  const shuffled = shuffle(all);
  const total = shuffled.length;
  const redCount = Math.min(15, Math.ceil(total / 2));
  const blueCount = Math.min(15, total - redCount);
  return {
    red: shuffled.slice(0, redCount),
    blue: shuffled.slice(redCount, redCount + blueCount),
  };
}

function getImagesByIds(ids) {
  if (!ids || ids.length === 0) return [];
  const placeholders = ids.map(() => '?').join(',');
  const rows = db.prepare(`SELECT id, filename FROM images WHERE id IN (${placeholders})`).all(...ids);
  const map = new Map(rows.map(r => [r.id, { id: r.id, filename: r.filename, url: '/assets/images/' + r.filename }]));
  return ids.map(id => map.get(id)).filter(Boolean);
}

function pickRandomTarget(board) {
  const unowned = board.filter(c => c.owner === null);
  if (unowned.length === 0) return null;
  return unowned[Math.floor(Math.random() * unowned.length)].word;
}

function createGame() {
  const id = generateGameId();
  const board = pickBoardWords();
  const { red, blue } = pickGameImages();

  const game = {
    id,
    state: 'waiting',
    board,
    red_images: red,
    blue_images: blue,
    red_score: 0,
    blue_score: 0,
    red_pass_used: 0,
    blue_pass_used: 0,
    red_exhausted: 0,
    blue_exhausted: 0,
    current_team: 'red',
    active_target: null,
    selected_image_ids: null,
    phase: 'clue_phase',
    created_at: Date.now(),
    // runtime-only
    roles: { red_clue_giver: null, red_player: null, blue_clue_giver: null, blue_player: null }, // role -> socketId
    disconnected: { red_clue_giver: false, red_player: false, blue_clue_giver: false, blue_player: false },
  };

  games.set(id, game);
  saveGame(game);
  return game;
}

function saveGame(game) {
  const exists = db.prepare('SELECT 1 FROM games WHERE id = ?').get(game.id);
  const data = {
    id: game.id,
    state: game.state,
    board: JSON.stringify(game.board),
    red_images: JSON.stringify(game.red_images),
    blue_images: JSON.stringify(game.blue_images),
    red_score: game.red_score,
    blue_score: game.blue_score,
    red_pass_used: game.red_pass_used,
    blue_pass_used: game.blue_pass_used,
    red_exhausted: game.red_exhausted,
    blue_exhausted: game.blue_exhausted,
    current_team: game.current_team,
    active_target: game.active_target,
    selected_image_ids: JSON.stringify(game.selected_image_ids),
    phase: game.phase,
    created_at: game.created_at,
  };

  if (exists) {
    db.prepare(`
      UPDATE games SET state=?, board=?, red_images=?, blue_images=?, red_score=?, blue_score=?,
        red_pass_used=?, blue_pass_used=?, red_exhausted=?, blue_exhausted=?, current_team=?,
        active_target=?, selected_image_ids=?, phase=?
      WHERE id=?
    `).run(
      data.state, data.board, data.red_images, data.blue_images, data.red_score, data.blue_score,
      data.red_pass_used, data.blue_pass_used, data.red_exhausted, data.blue_exhausted, data.current_team,
      data.active_target, data.selected_image_ids, data.phase, data.id
    );
  } else {
    db.prepare(`
      INSERT INTO games (id, state, board, red_images, blue_images, red_score, blue_score,
        red_pass_used, blue_pass_used, red_exhausted, blue_exhausted, current_team,
        active_target, selected_image_ids, phase, created_at)
      VALUES (@id, @state, @board, @red_images, @blue_images, @red_score, @blue_score,
        @red_pass_used, @blue_pass_used, @red_exhausted, @blue_exhausted, @current_team,
        @active_target, @selected_image_ids, @phase, @created_at)
    `).run(data);
  }
}

function getOrLoadGame(gameId) {
  if (games.has(gameId)) return games.get(gameId);
  const row = db.prepare('SELECT * FROM games WHERE id = ?').get(gameId);
  if (!row) return null;
  const game = {
    id: row.id,
    state: row.state,
    board: JSON.parse(row.board),
    red_images: JSON.parse(row.red_images),
    blue_images: JSON.parse(row.blue_images),
    red_score: row.red_score,
    blue_score: row.blue_score,
    red_pass_used: row.red_pass_used,
    blue_pass_used: row.blue_pass_used,
    red_exhausted: row.red_exhausted,
    blue_exhausted: row.blue_exhausted,
    current_team: row.current_team,
    active_target: row.active_target,
    selected_image_ids: row.selected_image_ids ? JSON.parse(row.selected_image_ids) : null,
    phase: row.phase || 'clue_phase',
    created_at: row.created_at,
    roles: { red_clue_giver: null, red_player: null, blue_clue_giver: null, blue_player: null },
    disconnected: { red_clue_giver: false, red_player: false, blue_clue_giver: false, blue_player: false },
  };
  games.set(gameId, game);
  return game;
}

// ---------- Game logic ----------

function removeImages(game, team, ids) {
  if (!ids || ids.length === 0) return;
  const key = team + '_images';
  const idSet = new Set(ids);
  game[key] = game[key].filter(id => !idSet.has(id));
}

function checkGameOver(game) {
  const unowned = game.board.filter(c => c.owner === null);
  if (unowned.length === 0) return true;
  if (game.red_exhausted && game.blue_exhausted) return true;
  return false;
}

function finishGame(game) {
  game.state = 'finished';
  game.active_target = null;
  game.selected_image_ids = null;
}

function afterTurn(game, usedTeam, intendedNextTeam) {
  if (game[usedTeam + '_images'].length === 0) {
    game[usedTeam + '_exhausted'] = 1;
  }

  if (checkGameOver(game)) {
    finishGame(game);
    return;
  }

  let nextTeam = intendedNextTeam;
  if (game[nextTeam + '_exhausted']) {
    const other = nextTeam === 'red' ? 'blue' : 'red';
    if (game[other + '_exhausted']) {
      finishGame(game);
      return;
    }
    nextTeam = other;
  }

  game.current_team = nextTeam;
  game.active_target = pickRandomTarget(game.board);
  if (game.active_target === null) {
    finishGame(game);
    return;
  }
  game.selected_image_ids = null;
  game.phase = 'clue_phase';
}

function resolveGuess(game, word) {
  const activeTeam = game.current_team;
  const opponent = activeTeam === 'red' ? 'blue' : 'red';
  const cell = game.board.find(c => c.word === word);
  const correct = word === game.active_target;

  if (correct) {
    cell.owner = activeTeam;
    game[activeTeam + '_score'] += 1;
    removeImages(game, activeTeam, game.selected_image_ids);
    afterTurn(game, activeTeam, activeTeam);
  } else {
    cell.owner = opponent;
    game[opponent + '_score'] += 1;
    removeImages(game, activeTeam, game.selected_image_ids);
    afterTurn(game, activeTeam, opponent);
  }
}

function resolvePass(game) {
  const activeTeam = game.current_team;
  const opponent = activeTeam === 'red' ? 'blue' : 'red';
  removeImages(game, activeTeam, game.selected_image_ids);
  game[activeTeam + '_pass_used'] = 1;
  afterTurn(game, activeTeam, opponent);
}

function startGameIfReady(game) {
  if (game.state !== 'waiting') return;
  const allFilled = ROLES.every(r => game.roles[r] !== null);
  if (!allFilled) return;

  game.state = 'playing';
  game.phase = 'clue_phase';
  game.current_team = 'red';
  game.active_target = pickRandomTarget(game.board);
}

// ---------- Role-filtered state ----------

function publicBoard(game) {
  return game.board.map(c => ({ word: c.word, owner: c.owner, pos: c.pos }));
}

function rolesStatus(game) {
  const status = {};
  for (const r of ROLES) {
    status[r] = {
      filled: game.roles[r] !== null,
      connected: game.roles[r] !== null && !game.disconnected[r],
    };
  }
  return status;
}

function filterState(game, role) {
  const base = {
    id: game.id,
    state: game.state,
    phase: game.phase,
    board: publicBoard(game),
    red_score: game.red_score,
    blue_score: game.blue_score,
    red_pass_used: !!game.red_pass_used,
    blue_pass_used: !!game.blue_pass_used,
    red_exhausted: !!game.red_exhausted,
    blue_exhausted: !!game.blue_exhausted,
    red_images_count: game.red_images.length,
    blue_images_count: game.blue_images.length,
    current_team: game.current_team,
    roles: rolesStatus(game),
    your_role: role || null,
  };

  if (game.state === 'finished') {
    if (game.red_score > game.blue_score) base.winner = 'red';
    else if (game.blue_score > game.red_score) base.winner = 'blue';
    else base.winner = 'tie';
  }

  if (role === 'red_clue_giver') {
    base.your_images = getImagesByIds(game.red_images);
    if (game.current_team === 'red') base.active_target = game.active_target;
    if (game.phase === 'guess_phase' && game.current_team === 'red') {
      base.selected_image_ids = game.selected_image_ids;
    }
  } else if (role === 'blue_clue_giver') {
    base.your_images = getImagesByIds(game.blue_images);
    if (game.current_team === 'blue') base.active_target = game.active_target;
    if (game.phase === 'guess_phase' && game.current_team === 'blue') {
      base.selected_image_ids = game.selected_image_ids;
    }
  } else if (role === 'red_player') {
    if (game.phase === 'guess_phase' && game.current_team === 'red') {
      base.selected_images = getImagesByIds(game.selected_image_ids);
    }
  } else if (role === 'blue_player') {
    if (game.phase === 'guess_phase' && game.current_team === 'blue') {
      base.selected_images = getImagesByIds(game.selected_image_ids);
    }
  }

  return base;
}

function broadcastGameState(game) {
  for (const role of ROLES) {
    const socketId = game.roles[role];
    if (socketId) {
      io.to(socketId).emit('game_update', filterState(game, role));
    }
  }
}

// ---------- Socket.io ----------

io.on('connection', (socket) => {
  socket.on('create_game', () => {
    const wordCount = db.prepare('SELECT COUNT(*) AS c FROM words').get().c;
    if (wordCount < 25) {
      return socket.emit('error', { message: 'Not enough words in the database (need at least 25)' });
    }
    const imageCount = db.prepare('SELECT COUNT(*) AS c FROM images').get().c;
    if (imageCount < 2) {
      return socket.emit('error', { message: 'Not enough images in the database (need at least 2)' });
    }
    const game = createGame();
    socket.emit('game_state', filterState(game, null));
  });

  socket.on('join_game', ({ game_id, role }) => {
    if (!game_id || !ROLES.includes(role)) {
      socket.emit('error', { message: 'Invalid game_id or role' });
      return;
    }

    const game = getOrLoadGame(game_id);
    if (!game) {
      socket.emit('error', { message: 'Game not found' });
      return;
    }

    // If role already taken by a connected socket, reject
    if (game.roles[role] && !game.disconnected[role] && game.roles[role] !== socket.id) {
      socket.emit('error', { message: 'Role already taken' });
      return;
    }

    // free previous role for this socket in this game, if any
    for (const r of ROLES) {
      if (game.roles[r] === socket.id) {
        game.roles[r] = null;
      }
    }

    game.roles[role] = socket.id;
    game.disconnected[role] = false;
    socket.data.gameId = game_id;
    socket.data.role = role;

    socket.join(game_id);

    startGameIfReady(game);
    saveGame(game);

    socket.emit('game_state', filterState(game, role));
    broadcastGameState(game);
  });

  socket.on('submit_clue', ({ game_id, role, image_ids }) => {
    const game = games.get(game_id);
    if (!game) return socket.emit('error', { message: 'Game not found' });
    if (game.state !== 'playing') return socket.emit('error', { message: 'Game not in progress' });
    if (game.phase !== 'clue_phase') return socket.emit('error', { message: 'Not in clue phase' });

    const expectedRole = game.current_team + '_clue_giver';
    if (role !== expectedRole || game.roles[role] !== socket.id) {
      return socket.emit('error', { message: 'Not your turn' });
    }

    if (!Array.isArray(image_ids) || image_ids.length === 0) {
      return socket.emit('error', { message: 'Select at least one image' });
    }

    const teamImages = new Set(game[game.current_team + '_images']);
    if (!image_ids.every(id => teamImages.has(id))) {
      return socket.emit('error', { message: 'Invalid image selection' });
    }

    game.selected_image_ids = image_ids;
    game.phase = 'guess_phase';

    saveGame(game);
    broadcastGameState(game);
  });

  socket.on('make_guess', ({ game_id, role, word }) => {
    const game = games.get(game_id);
    if (!game) return socket.emit('error', { message: 'Game not found' });
    if (game.state !== 'playing') return socket.emit('error', { message: 'Game not in progress' });
    if (game.phase !== 'guess_phase') return socket.emit('error', { message: 'Not in guess phase' });

    const expectedRole = game.current_team + '_player';
    if (role !== expectedRole || game.roles[role] !== socket.id) {
      return socket.emit('error', { message: 'Not your turn' });
    }

    const cell = game.board.find(c => c.word === word);
    if (!cell) return socket.emit('error', { message: 'Word not on board' });
    if (cell.owner !== null) return socket.emit('error', { message: 'Word already claimed' });

    resolveGuess(game, word);

    saveGame(game);
    broadcastGameState(game);
  });

  socket.on('use_pass', ({ game_id, role }) => {
    const game = games.get(game_id);
    if (!game) return socket.emit('error', { message: 'Game not found' });
    if (game.state !== 'playing') return socket.emit('error', { message: 'Game not in progress' });
    if (game.phase !== 'guess_phase') return socket.emit('error', { message: 'Not in guess phase' });

    const expectedRole = game.current_team + '_player';
    if (role !== expectedRole || game.roles[role] !== socket.id) {
      return socket.emit('error', { message: 'Not your turn' });
    }

    if (game[game.current_team + '_pass_used']) {
      return socket.emit('error', { message: 'Pass already used' });
    }

    if (!game.selected_image_ids || game.selected_image_ids.length === 0) {
      return socket.emit('error', { message: 'Clue giver must select images first' });
    }

    resolvePass(game);

    saveGame(game);
    broadcastGameState(game);
  });

  socket.on('disconnect', () => {
    const { gameId, role } = socket.data;
    if (!gameId || !role) return;
    const game = games.get(gameId);
    if (!game) return;
    if (game.roles[role] !== socket.id) return;

    if (game.state === 'waiting') {
      // free the slot so someone else can take it
      game.roles[role] = null;
      game.disconnected[role] = false;
    } else {
      // hold state, mark as disconnected
      game.disconnected[role] = true;
    }

    broadcastGameState(game);
  });
});

// Scan assets/images/ and register any new images in the DB
const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp']);
const imagesDir = path.join(__dirname, 'assets', 'images');
if (fs.existsSync(imagesDir)) {
  const files = fs.readdirSync(imagesDir).filter(f => IMAGE_EXTENSIONS.has(path.extname(f).toLowerCase()));
  const insertImage = db.prepare('INSERT OR IGNORE INTO images (filename) VALUES (?)');
  const insertMany = db.transaction((filenames) => {
    for (const f of filenames) insertImage.run(f);
  });
  insertMany(files);
  console.log(`Imported ${files.length} images from assets/images/`);
}

// Load seed words from assets/words/Kelimeler.csv
const wordsCsvPath = path.join(__dirname, 'assets', 'words', 'Kelimeler.csv');
if (fs.existsSync(wordsCsvPath)) {
  const raw = fs.readFileSync(wordsCsvPath, 'utf8').replace(/^﻿/, '');
  const words = raw
    .split('\n')
    .map(line => line.trim().replace(/^"(.*)"$/, '$1').trim())
    .filter(line => line.length > 0);
  const insertWord = db.prepare('INSERT OR IGNORE INTO words (word) VALUES (?)');
  const insertManyWords = db.transaction((ws) => {
    for (const w of ws) insertWord.run(w);
  });
  insertManyWords(words);
  console.log(`Loaded ${words.length} words from Kelimeler.csv`);
} else {
  console.warn('Warning: assets/words/Kelimeler.csv not found, skipping word seed');
}

server.listen(PORT, () => {
  console.log(`Server listening on http://localhost:${PORT}`);
});

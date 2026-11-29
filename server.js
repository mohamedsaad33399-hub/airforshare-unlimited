// AirForShare Unlimited — Deployable server (Node.js, zero dependencies)
// Rooms + text + files live ONLY in RAM. Nothing is written to disk.
// When a session ends (everyone leaves, or the creator ends it, or 5 min
// with nobody online) the room, its text and ALL its files are deleted.
// Free-hosting friendly: `node server.js` — no build step, no database.

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const HOST = '0.0.0.0';
// Max file size in MB (free hosts have little RAM — raise only if your plan allows it)
const MAX_FILE_MB = parseInt(process.env.MAX_FILE_MB || '100', 10);
const MAX_FILE_BYTES = MAX_FILE_MB * 1024 * 1024;
// A room with nobody online for this long is deleted (ms)
const EMPTY_ROOM_TTL_MS = 5 * 60 * 1000;
// Hard cap: a room never lives longer than this (ms) — safety net
const ROOM_MAX_AGE_MS = 12 * 60 * 60 * 1000;

const rooms = new Map(); // code -> room

function newCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no I, O, 0, 1 — easier to read out loud
  let code = '';
  for (let i = 0; i < 6; i++) code += chars[crypto.randomInt(chars.length)];
  return rooms.has(code) ? newCode() : code;
}
function hashPassword(password, salt) {
  return crypto.createHash('sha256').update(salt + ':' + password).digest('hex');
}
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}
function readJson(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > maxBytes) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}
function getRoom(code) {
  return rooms.get((code || '').toUpperCase());
}
function roomPublic(room) {
  return {
    code: room.code,
    name: room.name,
    text: room.text,
    textUpdatedAt: room.textUpdatedAt,
    usersOnline: [...room.users.values()].filter(u => Date.now() - u.lastSeen < 60000).length,
    files: [...room.files.values()].map(f => ({
      id: f.id, name: f.name, type: f.type, size: f.size, uploadedAt: f.uploadedAt,
    })),
  };
}
function touch(room, userId) {
  room.lastActivity = Date.now();
  if (userId) room.users.set(userId, { lastSeen: Date.now() });
}
function deleteRoom(code, reason) {
  const room = rooms.get(code);
  if (!room) return;
  // Wipe file buffers explicitly so nothing lingers in memory
  for (const f of room.files.values()) f.buffer = null;
  room.files.clear();
  room.text = '';
  rooms.delete(code);
  console.log(`[room deleted] ${code} — ${reason}`);
}

// Cleanup sweep every 30s: empty rooms + expired rooms are deleted
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    const online = [...room.users.values()].some(u => now - u.lastSeen < 60000);
    if (!online && now - room.lastActivity > EMPTY_ROOM_TTL_MS) {
      deleteRoom(code, 'no one online for 5 minutes (session ended)');
    } else if (now - room.createdAt > ROOM_MAX_AGE_MS) {
      deleteRoom(code, 'max room age reached (12h)');
    }
  }
}, 30000);

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml' };

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const pathname = url.pathname;

    // ---- Static frontend ----
    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      const file = fs.readFileSync(path.join(__dirname, 'public', 'index.html'));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(file);
    }
    if (req.method === 'GET' && pathname.startsWith('/public/')) {
      const safe = path.normalize(path.join(__dirname, pathname));
      if (!safe.startsWith(path.join(__dirname, 'public'))) return sendJson(res, 403, { error: 'forbidden' });
      if (!fs.existsSync(safe)) return sendJson(res, 404, { error: 'not found' });
      res.writeHead(200, { 'Content-Type': MIME[path.extname(safe)] || 'application/octet-stream' });
      return res.end(fs.readFileSync(safe));
    }
    if (req.method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, rooms: rooms.size, maxFileMB: MAX_FILE_MB });
    }

    // ---- Create room ----
    if (req.method === 'POST' && pathname === '/api/rooms') {
      const body = await readJson(req);
      const name = String(body.name || 'غرفة مشاركة').slice(0, 80);
      const password = String(body.password || '');
      if (password.length < 4) return sendJson(res, 400, { error: 'كلمة السر لازم تكون 4 حروف على الأقل' });
      const code = newCode();
      const salt = crypto.randomBytes(16).toString('hex');
      const userId = crypto.randomUUID();
      rooms.set(code, {
        code, name, salt, passwordHash: hashPassword(password, salt),
        text: '', textUpdatedAt: null, files: new Map(),
        users: new Map([[userId, { lastSeen: Date.now() }]]),
        createdAt: Date.now(), lastActivity: Date.now(),
      });
      console.log(`[room created] ${code} (${name})`);
      return sendJson(res, 201, { code, userId });
    }

    // ---- Room routes: /api/rooms/:code/... ----
    const m = pathname.match(/^\/api\/rooms\/([A-Za-z0-9]+)(?:\/(.*))?$/);
    if (!m) return sendJson(res, 404, { error: 'not found' });
    const code = m[1].toUpperCase();
    const sub = m[2] || '';
    const room = getRoom(code);
    if (!room) return sendJson(res, 404, { error: 'الغرفة مش موجودة أو اتمسحت' });

    const password = req.headers['x-password'] || url.searchParams.get('password') || '';
    const authed = password && hashPassword(String(password), room.salt) === room.passwordHash;
    const userId = req.headers['x-user-id'] || url.searchParams.get('userId') || '';

    // Join (POST) — also used to get a userId
    if (req.method === 'POST' && sub === 'join') {
      const body = await readJson(req).catch(() => ({}));
      const pw = String(body.password || '');
      if (!pw || hashPassword(pw, room.salt) !== room.passwordHash) {
        return sendJson(res, 401, { error: 'كلمة السر غير صحيحة' });
      }
      const newUserId = crypto.randomUUID();
      room.users.set(newUserId, { lastSeen: Date.now() });
      room.lastActivity = Date.now();
      return sendJson(res, 200, { ...roomPublic(room), userId: newUserId });
    }

    // Everything below needs the room password
    if (!authed) return sendJson(res, 401, { error: 'كلمة السر غير صحيحة' });

    // Poll state + heartbeat
    if (req.method === 'GET' && sub === 'state') {
      touch(room, userId);
      return sendJson(res, 200, roomPublic(room));
    }
    // Update shared text
    if (req.method === 'POST' && sub === 'text') {
      const body = await readJson(req, 5 * 1024 * 1024);
      room.text = String(body.text || '');
      room.textUpdatedAt = Date.now();
      touch(room, userId);
      return sendJson(res, 200, { ok: true });
    }
    // Upload a file (raw binary body, no base64 overhead)
    if (req.method === 'POST' && sub === 'files') {
      const fileName = decodeURIComponent(req.headers['x-file-name'] || 'file');
      const fileType = req.headers['x-file-type'] || 'application/octet-stream';
      const chunks = [];
      let size = 0;
      let tooBig = false;
      await new Promise((resolve) => {
        req.on('data', (c) => {
          size += c.length;
          if (size > MAX_FILE_BYTES) { tooBig = true; return; }
          chunks.push(c);
        });
        req.on('end', resolve);
        req.on('error', resolve);
      });
      if (tooBig) return sendJson(res, 413, { error: `الملف أكبر من الحد المسموح (${MAX_FILE_MB} ميجا)` });
      const id = crypto.randomUUID();
      room.files.set(id, { id, name: fileName.slice(0, 200), type: fileType, size, buffer: Buffer.concat(chunks), uploadedAt: Date.now() });
      touch(room, userId);
      console.log(`[upload] ${code} — ${fileName} (${size} bytes)`);
      return sendJson(res, 201, { ok: true, id, size });
    }
    // Download a file
    if (req.method === 'GET' && sub.startsWith('files/')) {
      const id = sub.split('/')[1];
      const file = room.files.get(id);
      if (!file) return sendJson(res, 404, { error: 'الملف مش موجود' });
      touch(room, userId);
      res.writeHead(200, {
        'Content-Type': file.type || 'application/octet-stream',
        'Content-Length': file.size,
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`,
      });
      return res.end(file.buffer);
    }
    // Delete a file
    if (req.method === 'DELETE' && sub.startsWith('files/')) {
      const id = sub.split('/')[1];
      const file = room.files.get(id);
      if (file) { file.buffer = null; room.files.delete(id); }
      touch(room, userId);
      return sendJson(res, 200, { ok: true });
    }
    // Leave (removes this user; if nobody is left, the 5-min sweep deletes the room)
    if (req.method === 'POST' && sub === 'leave') {
      const body = await readJson(req).catch(() => ({}));
      const uid = body.userId || userId;
      if (uid) room.users.delete(uid);
      room.lastActivity = Date.now();
      return sendJson(res, 200, { ok: true, usersOnline: room.users.size });
    }
    // End session NOW — deletes the room, its text and ALL files immediately
    if (req.method === 'POST' && sub === 'end') {
      deleteRoom(code, 'session ended by creator');
      return sendJson(res, 200, { ok: true, deleted: true });
    }

    return sendJson(res, 404, { error: 'not found' });
  } catch (e) {
    console.error(e);
    if (!res.headersSent) sendJson(res, 500, { error: 'خطأ في السيرفر' });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`AirForShare Unlimited running on http://${HOST}:${PORT} (max file ${MAX_FILE_MB} MB, files live in RAM only)`);
});

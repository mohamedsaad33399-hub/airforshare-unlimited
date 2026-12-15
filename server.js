// AirForShare Unlimited — Deployable server (Node.js, zero dependencies)
// Rooms + text + files live ONLY in RAM. Nothing is written to disk.
// When a session ends (the admin leaves or ends it, or 5 min
// with nobody online) the room, its text and ALL its files are deleted.
// Only the admin can delete the room; anyone else just leaves.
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
// Total storage cap per room (protects server RAM; files+voices live in memory)
const MAX_ROOM_MB = parseInt(process.env.MAX_ROOM_MB || '500', 10);
// When the last admin leaves, the room survives this long for an admin to return
const ADMIN_GRACE_MS = (parseFloat(process.env.ADMIN_GRACE_MIN || '10') || 10) * 60 * 1000;
function isAdminOf(room, uid) { return !!uid && !!room.admins && room.admins.has(uid); }
function anyAdminOnline(room, exceptUid) {
  const now = Date.now();
  for (const uid of (room.admins || [])) {
    if (uid === exceptUid) continue;
    const u = room.users.get(uid);
    if (u && now - u.lastSeen < 90000) return true;
  }
  return false;
}
const MAX_ROOM_BYTES = MAX_ROOM_MB * 1024 * 1024;
function roomStorageBytes(room) {
  let total = 0;
  for (const f of room.files.values()) if (!f.expiresAt || f.expiresAt > Date.now()) total += f.size || 0;
  if (room.voices) for (const v of room.voices.values()) total += v.buffer ? v.buffer.length : 0;
  return total;
}
function cleanExpireSec(v) {
  const n = parseInt(v || '0', 10) || 0;
  return n > 0 && n <= 86400 ? n : 0;
}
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
function roomPublic(room, userId) {
  const isAdmin = isAdminOf(room, userId);
  const online = [...room.users.entries()].filter(([, u]) => Date.now() - u.lastSeen < 60000);
  return {
    code: room.code,
    name: room.name,
    text: room.text,
    textUpdatedAt: room.textUpdatedAt,
    usersOnline: online.length,
    users: online.map(([uid, u]) => ({ memberId: u.memberId || '', name: u.name || 'ضيف', isAdmin: isAdminOf(room, uid), isCreator: uid === room.adminUserId, avatar: u.avatar || '', color: u.color || avatarColor(u.name), seenUpTo: u.seenUpTo || 0, isMe: uid === userId, role: u.role || 'member' })),
    locked: !!room.locked,
    isCreator: !!userId && userId === room.adminUserId,
    graceEndsAt: room.adminLeftAt ? room.adminLeftAt + ADMIN_GRACE_MS : null,
    expiresAt: room.expiresAt || null,
    myRole: (room.users.get(userId) || {}).role || 'member',
    pinnedFileId: room.pinnedFileId || null,
    textUpdatedBy: room.textUpdatedBy || '',
    callMembers: [...(room.callMembers || [])].map(uid => { const u = room.users.get(uid); return u ? { memberId: u.memberId || '', name: u.name || 'ضيف', avatar: u.avatar || '', color: u.color || avatarColor(u.name), sharing: !!u.sharing, isMe: uid === userId, audioSeq: u.audioSeq || 0 } : null; }).filter(Boolean),
    signals: (() => { const q = room.signalQueue && room.signalQueue.get(userId); if (!q || !q.length) return []; room.signalQueue.set(userId, []); return q; })(),
    screen: (room.screenFrame && Date.now() - room.screenFrame.time < 5000) ? { seq: room.screenFrame.seq, name: room.screenFrame.name, memberId: room.screenFrame.memberId } : null,
    cams: room.camFrames ? [...room.camFrames.values()].filter(c => Date.now() - c.time < 5000).map(c => ({ memberId: c.memberId, name: c.name, seq: c.seq })) : [],
    tasks: room.tasks || [],
    poll: room.poll ? { question: room.poll.question, by: room.poll.by, options: room.poll.options.map(o => ({ text: o.text, votes: o.votes.size })), myVote: room.poll.options.findIndex(o => o.votes.has(userId)), total: room.poll.options.reduce((a, o) => a + o.votes.size, 0) } : null,
    annotations: (room.annotations || []).filter(a => Date.now() - a.time < 6000),
    timer: (room.timer && room.timer.endsAt > Date.now()) ? room.timer : null,
    callSettings: room.callSettings || { call: true, camera: true, screen: true },
    messages: (room.messages || []).filter(mm => !mm.expiresAt || mm.expiresAt > Date.now()),
    storageBytes: roomStorageBytes(room),
    maxRoomMB: MAX_ROOM_MB,
    typing: [...(room.typing || new Map()).entries()].filter(([uid, t]) => uid !== userId && t.until > Date.now()).map(([, t]) => ({ name: t.name, avatar: t.avatar || '' })),
    pinned: room.pinnedMessageId ? (room.messages.find(mm => mm.id === room.pinnedMessageId) || null) : null,
    isAdmin,
    pending: isAdmin ? [...room.pending.values()].filter(p => p.status === 'pending').map(p => ({ requestId: p.requestId, name: p.name, avatar: p.avatar || '', color: avatarColor(p.name), createdAt: p.createdAt, role: p.role || 'member' })) : [],
    files: [...room.files.values()].filter(f => !f.expiresAt || f.expiresAt > Date.now()).map(f => ({
      id: f.id, name: f.name, type: f.type, size: f.size, uploadedAt: f.uploadedAt, expiresAt: f.expiresAt || null, uploadedBy: f.uploadedBy || 'ضيف', uploadedByAvatar: f.uploadedByAvatar || '', uploadedByColor: f.uploadedByColor || avatarColor(f.uploadedBy),
    })),
  };
}
function touch(room, userId, silent) {
  room.lastActivity = Date.now();
  if (isAdminOf(room, userId)) room.adminLeftAt = null;
  if (!silent) notifyRoom(room);
  if (userId && room.users.has(userId)) { const prev = room.users.get(userId); room.users.set(userId, { lastSeen: Date.now(), name: prev.name || 'ضيف', avatar: prev.avatar || '', color: prev.color || avatarColor(prev.name), memberId: prev.memberId || crypto.randomUUID().slice(0, 8), seenUpTo: prev.seenUpTo || 0, role: prev.role || 'member', sharing: !!prev.sharing }); }
}
// Avatar color: deterministic per name, from a fixed palette
const AVATAR_COLORS = ['#ef4444','#f97316','#f59e0b','#84cc16','#22c55e','#14b8a6','#06b6d4','#3b82f6','#8b5cf6','#ec4899','#f43f5e','#78716c'];
function avatarColor(name) {
  let h = 0;
  for (const ch of String(name || '')) h = (h * 31 + ch.codePointAt(0)) % 997;
  return AVATAR_COLORS[h % AVATAR_COLORS.length];
}
function cleanAvatar(v) {
  const a = String(v || '').trim().slice(0, 12);
  return a && !/\s/.test(a) ? a : '';
}
// Serve a buffer with HTTP Range support so browsers can seek/replay audio & video
function serveBuffer(req, res, buffer, type, extraHeaders) {
  const total = buffer.length;
  const range = req.headers.range;
  const base = { 'Content-Type': type, 'Accept-Ranges': 'bytes', ...(extraHeaders || {}) };
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    if (m) {
      const start = m[1] ? parseInt(m[1], 10) : 0;
      const end = m[2] ? Math.min(parseInt(m[2], 10), total - 1) : total - 1;
      if (start < total && start <= end) {
        res.writeHead(206, { ...base, 'Content-Range': `bytes ${start}-${end}/${total}`, 'Content-Length': end - start + 1 });
        return res.end(buffer.subarray(start, end + 1));
      }
    }
  }
  res.writeHead(200, { ...base, 'Content-Length': total });
  return res.end(buffer);
}
// ---- ZIP builder (store method, zero dependencies) for "download all files" ----
const CRC_TABLE = (() => { const t = []; for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(buf) { let c = 0xFFFFFFFF; for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }
function buildZip(files) {
  const chunks = [], central = [], used = new Map();
  let offset = 0;
  for (const f of files) {
    let name = f.name || 'file';
    if (used.has(name)) {
      const n = used.get(name) + 1; used.set(name, n);
      const dot = name.lastIndexOf('.');
      name = dot > 0 ? name.slice(0, dot) + ' (' + n + ')' + name.slice(dot) : name + ' (' + n + ')';
    } else used.set(name, 0);
    const nameBuf = Buffer.from(name, 'utf8');
    const data = f.buffer, crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8); local.writeUInt16LE(0, 10); local.writeUInt16LE(0x21, 12);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26); local.writeUInt16LE(0, 28);
    chunks.push(local, nameBuf, data);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(20, 4); cen.writeUInt16LE(20, 6); cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt16LE(0, 10); cen.writeUInt16LE(0, 12); cen.writeUInt16LE(0x21, 14);
    cen.writeUInt32LE(crc, 16); cen.writeUInt32LE(data.length, 20); cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28); cen.writeUInt32LE(offset, 42);
    central.push(cen, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralBuf.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, centralBuf, end]);
}
// Instant updates (SSE): every mutation pings connected members, who re-poll at once
function notifyRoom(room) {
  if (!room.subscribers) return;
  for (const res of room.subscribers) { try { res.write('data: update\n\n'); } catch (e) {} }
}
function deleteRoom(code, reason) {
  const room = rooms.get(code);
  if (!room) return;
  if (room.subscribers) { for (const res of room.subscribers) { try { res.end(); } catch (e) {} } room.subscribers.clear(); }
  // Wipe file buffers explicitly so nothing lingers in memory
  for (const f of room.files.values()) f.buffer = null;
  room.files.clear();
  if (room.messages) room.messages.length = 0;
  if (room.voices) { for (const v of room.voices.values()) v.buffer = null; room.voices.clear(); }
  room.text = '';
  rooms.delete(code);
  console.log(`[room deleted] ${code} — ${reason}`);
}

// Cleanup sweep every 30s: empty rooms + expired rooms are deleted
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    for (const [rid, p] of room.pending) {
      if (p.status === 'pending' && now - p.createdAt > 5 * 60 * 1000) room.pending.delete(rid);
    }
    // Self-destruct: expired messages and files vanish on their own
    if (room.messages) {
      for (let i = room.messages.length - 1; i >= 0; i--) {
        if (room.messages[i].expiresAt && room.messages[i].expiresAt <= now) {
          if (room.pinnedMessageId === room.messages[i].id) room.pinnedMessageId = null;
          room.messages.splice(i, 1);
        }
      }
    }
    for (const [fid, f] of room.files) {
      if (f.expiresAt && f.expiresAt <= now) { f.buffer = null; room.files.delete(fid); }
    }
    // Admin grace: no admin online (left or crashed) starts the countdown
    if (!room.adminLeftAt && room.admins && room.admins.size && !anyAdminOnline(room)) {
      const lastAdminSeen = Math.max(0, ...[...room.admins].map(uid => { const u = room.users.get(uid); return u ? u.lastSeen : 0; }));
      if (lastAdminSeen && now - lastAdminSeen > 90000) { room.adminLeftAt = lastAdminSeen; notifyRoom(room); }
    }
    if (room.expiresAt && now > room.expiresAt) {
      deleteRoom(code, 'room lifetime ended (creator-chosen TTL)');
      continue;
    }
    if (room.adminLeftAt && now - room.adminLeftAt > ADMIN_GRACE_MS) {
      deleteRoom(code, 'admin grace expired (no admin returned in 10 minutes)');
      continue;
    }
    const online = [...room.users.values()].some(u => now - u.lastSeen < 60000);
    if (!online && !room.adminLeftAt && now - room.lastActivity > EMPTY_ROOM_TTL_MS) {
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
    if (req.method === 'GET' && (pathname === '/sw.js' || pathname === '/manifest.json')) {
      const file = path.join(__dirname, 'public', pathname.slice(1));
      if (!fs.existsSync(file)) return sendJson(res, 404, { error: 'not found' });
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      return res.end(fs.readFileSync(file));
    }
    if (req.method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, rooms: rooms.size, maxFileMB: MAX_FILE_MB });
    }

    // ---- Create room ----
    if (req.method === 'POST' && pathname === '/api/rooms') {
      const body = await readJson(req);
      const name = String(body.name || 'غرفة مشاركة').slice(0, 80);
      const userName = String(body.userName || 'المسؤول').slice(0, 40) || 'المسؤول';
      const userAvatar = cleanAvatar(body.avatar);
      const password = String(body.password || '');
      if (password.length < 4) return sendJson(res, 400, { error: 'الباسورد لازم يكون 4 حروف أقل حاجة' });
      const code = newCode();
      const salt = crypto.randomBytes(16).toString('hex');
      const userId = crypto.randomUUID();
      const ttlMin = [60, 180, 360].includes(parseInt(body.ttlMin, 10)) ? parseInt(body.ttlMin, 10) : 0;
      const viewerPassword = String(body.viewerPassword || '');
      if (viewerPassword && viewerPassword.length < 4) return sendJson(res, 400, { error: 'باسورد المشاهدة لازم يكون 4 حروف أقل حاجة' });
      if (viewerPassword && viewerPassword === password) return sendJson(res, 400, { error: 'باسورد المشاهدة لازم يختلف عن باسورد الغرفة' });
      rooms.set(code, {
        code, name, salt, passwordHash: hashPassword(password, salt),
        expiresAt: ttlMin ? Date.now() + ttlMin * 60000 : null,
        viewerPasswordHash: viewerPassword ? hashPassword(viewerPassword, salt) : null,
        pinnedFileId: null, textUpdatedBy: '',
        callMembers: new Set(), signalQueue: new Map(), audioQueues: new Map(), screenFrame: null,
        camFrames: new Map(), tasks: [], poll: null, annotations: [], timer: null,
        callSettings: { call: true, camera: true, screen: true },
        text: '', textUpdatedAt: null, files: new Map(), messages: [], voices: new Map(),
        users: new Map([[userId, { lastSeen: Date.now(), name: userName, avatar: userAvatar, color: avatarColor(userName), memberId: crypto.randomUUID().slice(0, 8) }]]),
        locked: false,
        adminUserId: userId, admins: new Set([userId]), adminLeftAt: null, pending: new Map(), typing: new Map(), pinnedMessageId: null,
        createdAt: Date.now(), lastActivity: Date.now(),
      });
      console.log(`[room created] ${code} (${name}) admin=${userId}`);
      return sendJson(res, 201, { code, userId, isAdmin: true });
    }

    // ---- Room routes: /api/rooms/:code/... ----
    const m = pathname.match(/^\/api\/rooms\/([A-Za-z0-9]+)(?:\/(.*))?$/);
    if (!m) return sendJson(res, 404, { error: 'not found' });
    const code = m[1].toUpperCase();
    const sub = m[2] || '';
    const room = getRoom(code);
    if (!room) return sendJson(res, 404, { error: 'الغرفة مش موجودة أو اتمسحت' });

    const password = req.headers['x-password'] || url.searchParams.get('password') || '';
    const pwHash = password ? hashPassword(String(password), room.salt) : '';
    const authed = password && (pwHash === room.passwordHash || (room.viewerPasswordHash && pwHash === room.viewerPasswordHash));
    const userId = req.headers['x-user-id'] || url.searchParams.get('userId') || '';

    // Join (POST) — creates an approval request; the admin must accept it
    if (req.method === 'POST' && sub === 'join') {
      const body = await readJson(req).catch(() => ({}));
      const pw = String(body.password || '');
      const joinHash = pw ? hashPassword(pw, room.salt) : '';
      const role = joinHash === room.passwordHash ? 'member' : (room.viewerPasswordHash && joinHash === room.viewerPasswordHash ? 'viewer' : null);
      if (!role) {
        return sendJson(res, 401, { error: 'الباسورد غلط' });
      }
      if (room.locked) return sendJson(res, 403, { error: 'الغرفة مقفولة من المسؤول دلوقتي 🔐 — استنى لما يفتحها' });
      const newUserId = crypto.randomUUID();
      const requestId = crypto.randomUUID();
      const name = String(body.name || 'ضيف').slice(0, 40) || 'ضيف';
      room.pending.set(requestId, { requestId, userId: newUserId, name, avatar: cleanAvatar(body.avatar), status: 'pending', createdAt: Date.now(), role });
      room.lastActivity = Date.now();
      notifyRoom(room);
      return sendJson(res, 200, { pending: true, requestId, userId: newUserId });
    }
    // Check a join request's status (pending / approved / rejected)
    if (req.method === 'GET' && sub.startsWith('request/')) {
      const requestId = sub.split('/')[1];
      const p = room.pending.get(requestId);
      if (!p) return sendJson(res, 404, { error: 'الطلب مش موجود' });
      if (p.status === 'approved') return sendJson(res, 200, { ...roomPublic(room, p.userId), userId: p.userId, status: 'approved' });
      return sendJson(res, 200, { status: p.status });
    }

    // Everything below needs the room password
    if (!authed) return sendJson(res, 401, { error: 'الباسورد غلط' });
    // And membership: pending joiners (not yet approved by the admin) get nothing
    if (!room.users.has(userId) && sub !== 'leave') {
      return sendJson(res, 401, { error: 'مستني موافقة مسؤول الغرفة' });
    }
    const myRole = (room.users.get(userId) || {}).role || 'member';
    if (myRole === 'viewer' && req.method !== 'GET' && !['seen', 'leave', 'profile', 'call', 'signal', 'call-audio'].includes(sub)) {
      return sendJson(res, 403, { error: 'انت في وضع المشاهدة بس يا دولي 👀' });
    }

    // Poll state + heartbeat
    if (req.method === 'GET' && sub === 'state') {
      touch(room, userId, true);
      return sendJson(res, 200, roomPublic(room, userId));
    }
    // Instant-update stream (Server-Sent Events); client re-polls on each ping
    if (req.method === 'GET' && sub === 'events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no' });
      res.write(': connected\n\n');
      if (!room.subscribers) room.subscribers = new Set();
      room.subscribers.add(res);
      touch(room, userId, true);
      const hb = setInterval(() => { try { res.write(': hb\n\n'); } catch (e) {} }, 25000);
      req.on('close', () => { clearInterval(hb); if (room.subscribers) room.subscribers.delete(res); });
      return;
    }
    // Approve / reject a join request — admin only
    if (req.method === 'POST' && sub.startsWith('pending/')) {
      if (!isAdminOf(room, userId)) return sendJson(res, 403, { error: 'بس مسؤول الغرفة يقدر يقبل أو يرفض' });
      const parts = sub.split('/');
      const requestId = parts[1];
      const action = parts[2];
      const p = room.pending.get(requestId);
      if (!p) return sendJson(res, 404, { error: 'الطلب مش موجود' });
      if (action === 'approve') {
        p.status = 'approved';
        room.users.set(p.userId, { lastSeen: Date.now(), name: p.name || 'ضيف', avatar: p.avatar || '', color: avatarColor(p.name), memberId: crypto.randomUUID().slice(0, 8), role: p.role || 'member' });
        room.lastActivity = Date.now();
        notifyRoom(room);
        return sendJson(res, 200, { ok: true, approved: true });
      }
      if (action === 'reject') {
        p.status = 'rejected';
        return sendJson(res, 200, { ok: true, rejected: true });
      }
      return sendJson(res, 404, { error: 'not found' });
    }
    // Send a chat message (shows sender name + time)
    if (req.method === 'POST' && sub === 'messages') {
      const body = await readJson(req, 64 * 1024);
      const text = String(body.text || '').trim().slice(0, 2000);
      if (!text) return sendJson(res, 400, { error: 'اكتب رسالة الأول' });
      const sender = room.users.get(userId);
      let replyTo = null;
      if (body.replyToId) {
        const orig = room.messages.find(mm => mm.id === String(body.replyToId));
        if (orig) replyTo = { id: orig.id, name: orig.name, text: orig.type === 'voice' ? '🎙️ ريكورد صوتي' : String(orig.text || '').slice(0, 120) };
      }
      if (room.typing) room.typing.delete(userId);
      const expireSec = cleanExpireSec(body.expireSec);
      room.messages.push({ id: crypto.randomUUID(), userId, name: sender ? sender.name : 'ضيف', avatar: sender ? (sender.avatar || '') : '', color: sender ? (sender.color || avatarColor(sender.name)) : avatarColor('ضيف'), text, time: Date.now(), type: 'text', reactions: {}, replyTo, expiresAt: expireSec ? Date.now() + expireSec * 1000 : null });
      if (room.messages.length > 200) room.messages.splice(0, room.messages.length - 200);
      touch(room, userId);
      return sendJson(res, 200, { ok: true });
    }
    // Send a voice message (recorded audio, max 5 MB ~ a few minutes)
    if (req.method === 'POST' && sub === 'voice') {
      const type = req.headers['x-file-type'] || 'audio/webm';
      const duration = Math.min(600, Math.max(0, parseInt(req.headers['x-duration'] || '0', 10) || 0));
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 5 * 1024 * 1024) return sendJson(res, 413, { error: 'الريكورد أكبر من 5 ميجا — سجل واحد أقصر' });
        chunks.push(chunk);
      }
      const id = crypto.randomUUID();
      room.voices.set(id, { id, buffer: Buffer.concat(chunks), type: type.slice(0, 80) });
      const sender = room.users.get(userId);
      room.messages.push({ id: crypto.randomUUID(), userId, name: sender ? sender.name : 'ضيف', avatar: sender ? (sender.avatar || '') : '', color: sender ? (sender.color || avatarColor(sender.name)) : avatarColor('ضيف'), text: '', time: Date.now(), type: 'voice', voiceId: id, duration, reactions: {} });
      if (room.messages.length > 200) room.messages.splice(0, room.messages.length - 200);
      touch(room, userId);
      return sendJson(res, 200, { ok: true });
    }
    // React to a message (toggle: same emoji again removes it)
    if (req.method === 'POST' && sub.startsWith('messages/') && sub.endsWith('/react')) {
      const msgId = sub.split('/')[1];
      const body = await readJson(req, 64 * 1024);
      const emoji = String(body.emoji || '').trim().slice(0, 12);
      if (!emoji || /\s/.test(emoji)) return sendJson(res, 400, { error: 'ريأكت غير مدعوم' });
      const msg = room.messages.find(m => m.id === msgId);
      if (!msg) return sendJson(res, 404, { error: 'الرسالة مش موجودة' });
      if (!msg.reactions) msg.reactions = {};
      const list = msg.reactions[emoji] || [];
      const i = list.indexOf(userId);
      if (i >= 0) list.splice(i, 1); else list.push(userId);
      if (list.length) msg.reactions[emoji] = list; else delete msg.reactions[emoji];
      touch(room, userId);
      return sendJson(res, 200, { ok: true, reactions: msg.reactions });
    }
    // Edit own message (text only)
    if (req.method === 'POST' && sub.startsWith('messages/') && sub.endsWith('/edit')) {
      const msgId = sub.split('/')[1];
      const body = await readJson(req, 64 * 1024);
      const text = String(body.text || '').trim().slice(0, 2000);
      const msg = room.messages.find(mm => mm.id === msgId);
      if (!msg || msg.deleted) return sendJson(res, 404, { error: 'الرسالة مش موجودة' });
      if (msg.userId !== userId) return sendJson(res, 403, { error: 'تقدر تعدل رسايلك انت بس' });
      if (msg.type !== 'text') return sendJson(res, 400, { error: 'الريكوردات ما بتتعدلش' });
      if (!text) return sendJson(res, 400, { error: 'اكتب الرسالة الأول' });
      msg.text = text; msg.edited = true;
      touch(room, userId);
      return sendJson(res, 200, { ok: true });
    }
    // Delete a message (own, or admin deleting anyone's) — leaves a tombstone
    if (req.method === 'POST' && sub.startsWith('messages/') && sub.endsWith('/delete')) {
      const msgId = sub.split('/')[1];
      const msg = room.messages.find(mm => mm.id === msgId);
      if (!msg) return sendJson(res, 404, { error: 'الرسالة مش موجودة' });
      if (msg.userId !== userId && !isAdminOf(room, userId)) return sendJson(res, 403, { error: 'تقدر تمسح رسايلك انت بس' });
      if (msg.type === 'voice' && msg.voiceId && room.voices.has(msg.voiceId)) {
        room.voices.get(msg.voiceId).buffer = null;
        room.voices.delete(msg.voiceId);
      }
      msg.deleted = true; msg.text = ''; msg.reactions = {}; msg.replyTo = null;
      if (room.pinnedMessageId === msg.id) room.pinnedMessageId = null;
      touch(room, userId);
      return sendJson(res, 200, { ok: true });
    }
    // Promote / demote a co-admin — room creator only
    if (req.method === 'POST' && (sub === 'promote' || sub === 'demote')) {
      if (userId !== room.adminUserId) return sendJson(res, 403, { error: 'بس اللي عمل الغرفة يقدر يعيّن مسؤولين' });
      const body = await readJson(req, 16 * 1024).catch(() => ({}));
      const target = [...room.users.entries()].find(([, u]) => u.memberId && u.memberId === String(body.memberId || ''));
      if (!target) return sendJson(res, 404, { error: 'العضو مش موجود في الغرفة' });
      if (target[0] === room.adminUserId) return sendJson(res, 400, { error: 'انت المسؤول الأصلي يا دولي' });
      if (sub === 'promote') room.admins.add(target[0]); else room.admins.delete(target[0]);
      if (room.admins.size && anyAdminOnline(room)) room.adminLeftAt = null;
      touch(room, userId);
      return sendJson(res, 200, { ok: true, name: target[1].name || 'ضيف', isAdmin: room.admins.has(target[0]) });
    }
    // Kick a member — admin only (they must request approval again to return)
    if (req.method === 'POST' && sub === 'kick') {
      if (!isAdminOf(room, userId)) return sendJson(res, 403, { error: 'بس مسؤول الغرفة يقدر يطرد' });
      const body = await readJson(req, 16 * 1024).catch(() => ({}));
      const target = [...room.users.entries()].find(([, u]) => u.memberId && u.memberId === String(body.memberId || ''));
      if (!target) return sendJson(res, 404, { error: 'العضو مش موجود في الغرفة' });
      if (isAdminOf(room, target[0])) return sendJson(res, 400, { error: 'ما تقدرش تطرد مسؤول — نزّله من المسؤولية الأول' });
      room.users.delete(target[0]);
      if (room.admins) room.admins.delete(target[0]);
      if (room.typing) room.typing.delete(target[0]);
      touch(room, userId);
      return sendJson(res, 200, { ok: true, kicked: target[1].name || 'ضيف' });
    }
    // Lock / unlock the room door — admin only; locked = no new join requests
    if (req.method === 'POST' && sub === 'lock') {
      if (!isAdminOf(room, userId)) return sendJson(res, 403, { error: 'بس مسؤول الغرفة يقدر يقفل الباب' });
      const body = await readJson(req, 16 * 1024).catch(() => ({}));
      room.locked = !!body.locked;
      touch(room, userId);
      return sendJson(res, 200, { ok: true, locked: room.locked });
    }
    // Seen receipts: member reports the newest message time they have seen
    if (req.method === 'POST' && sub === 'seen') {
      const body = await readJson(req, 16 * 1024).catch(() => ({}));
      const u = room.users.get(userId);
      const upTo = parseInt(body.upTo, 10) || 0;
      if (u && upTo > (u.seenUpTo || 0)) { u.seenUpTo = upTo; notifyRoom(room); }
      return sendJson(res, 200, { ok: true });
    }
    // Change own display name / avatar inside the room
    if (req.method === 'POST' && sub === 'profile') {
      const body = await readJson(req, 16 * 1024).catch(() => ({}));
      const u = room.users.get(userId);
      if (!u) return sendJson(res, 404, { error: 'انت مش في الغرفة' });
      const name = String(body.name || '').trim().slice(0, 40);
      if (name) { u.name = name; u.color = avatarColor(name); }
      if (body.avatar !== undefined) u.avatar = cleanAvatar(body.avatar);
      touch(room, userId);
      return sendJson(res, 200, { ok: true, name: u.name, avatar: u.avatar });
    }
    // Pin a file to the top of the list — admin only
    if (req.method === 'POST' && sub === 'pin-file') {
      if (!isAdminOf(room, userId)) return sendJson(res, 403, { error: 'بس مسؤول الغرفة يقدر يثبت ملف' });
      const body = await readJson(req, 16 * 1024).catch(() => ({}));
      const fid = String(body.fileId || '');
      room.pinnedFileId = (fid && room.files.has(fid) && room.pinnedFileId !== fid) ? fid : null;
      touch(room, userId);
      return sendJson(res, 200, { ok: true, pinnedFileId: room.pinnedFileId });
    }
    // Voice call presence (WebRTC mesh; media goes peer-to-peer, server only signals)
    if (req.method === 'POST' && sub === 'call') {
      const body = await readJson(req, 16 * 1024).catch(() => ({}));
      if (!room.callMembers) room.callMembers = new Set();
      const u = room.users.get(userId);
      if (body.action === 'join') {
        if (room.callSettings && room.callSettings.call === false && !isAdminOf(room, userId)) return sendJson(res, 403, { error: 'المسؤول قافل المكالمة في الغرفة دي 🔒' });
        room.callMembers.add(userId);
      }
      else if (body.action === 'leave') { room.callMembers.delete(userId); if (u) u.sharing = false; }
      else if (body.action === 'sharing') { if (u) u.sharing = !!body.sharing; }
      touch(room, userId);
      return sendJson(res, 200, { ok: true, inCall: room.callMembers.has(userId) });
    }
    // WebRTC signaling relay: deliver to one member's queue, drained via state
    if (req.method === 'POST' && sub === 'signal') {
      const body = await readJson(req, 256 * 1024).catch(() => ({}));
      const toMember = String(body.to || '');
      let toUserId = null;
      for (const [uid, u] of room.users.entries()) if (u.memberId === toMember) { toUserId = uid; break; }
      if (!toUserId) return sendJson(res, 404, { error: 'الشخص ده مش موجود' });
      const me = room.users.get(userId);
      if (!room.signalQueue) room.signalQueue = new Map();
      const q = room.signalQueue.get(toUserId) || [];
      if (q.length < 200) q.push({ from: me ? me.memberId : '', fromName: me ? me.name : 'ضيف', type: String(body.type || ''), data: body.data || null, time: Date.now() });
      room.signalQueue.set(toUserId, q);
      notifyRoom(room);
      return sendJson(res, 200, { ok: true });
    }
    // Relayed call audio fallback (browsers without WebRTC): raw PCM16 16kHz chunks
    if (sub === 'call-audio' && req.method === 'POST') {
      if (!room.callMembers || !room.callMembers.has(userId)) return sendJson(res, 403, { error: 'انت مش في المكالمة' });
      const seq = parseInt(req.headers['x-seq'], 10) || 0;
      const chunks = []; let size = 0;
      await new Promise((resolve) => {
        req.on('data', (c) => { size += c.length; if (size <= 65536) chunks.push(c); });
        req.on('end', resolve); req.on('error', resolve);
      });
      if (!room.audioQueues) room.audioQueues = new Map();
      const q = room.audioQueues.get(userId) || [];
      q.push({ seq, buf: Buffer.concat(chunks), time: Date.now() });
      while (q.length > 40) q.shift();
      room.audioQueues.set(userId, q);
      const u = room.users.get(userId);
      if (u) u.audioSeq = seq;
      return sendJson(res, 200, { ok: true });
    }
    if (sub === 'call-audio' && req.method === 'GET') {
      const memberId = url.searchParams.get('memberId') || '';
      const from = parseInt(url.searchParams.get('from'), 10) || 0;
      let senderId = null;
      for (const [uid, u] of room.users.entries()) if (u.memberId === memberId) { senderId = uid; break; }
      if (!senderId || !room.audioQueues) return sendJson(res, 200, { chunks: [] });
      const q = (room.audioQueues.get(senderId) || []).filter(c => c.seq > from).slice(-12);
      return sendJson(res, 200, { chunks: q.map(c => ({ seq: c.seq, b64: c.buf.toString('base64') })) });
    }
    // Relayed screen frames fallback (JPEG snapshots, latest only)
    if (sub === 'call-screen' && req.method === 'POST') {
      if (room.callSettings && room.callSettings.screen === false && !isAdminOf(room, userId)) return sendJson(res, 403, { error: 'المسؤول قافل مشاركة الشاشة في الغرفة دي 🔒' });
      if (!room.callMembers || !room.callMembers.has(userId)) return sendJson(res, 403, { error: 'انت مش في المكالمة' });
      const chunks = []; let size = 0;
      await new Promise((resolve) => {
        req.on('data', (c) => { size += c.length; if (size <= 524288) chunks.push(c); });
        req.on('end', resolve); req.on('error', resolve);
      });
      const u = room.users.get(userId);
      room.screenFrame = { seq: (room.screenFrame ? room.screenFrame.seq + 1 : 1), buf: Buffer.concat(chunks), name: u ? u.name : 'ضيف', memberId: u ? u.memberId : '', time: Date.now() };
      notifyRoom(room);
      return sendJson(res, 200, { ok: true, seq: room.screenFrame.seq });
    }
    if (sub === 'call-screen' && req.method === 'GET') {
      if (!room.screenFrame) return sendJson(res, 404, { error: 'مفيش شاشة بتتشارك' });
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' });
      return res.end(room.screenFrame.buf);
    }
    // Relayed camera frames (JPEG snapshots per member)
    if (sub === 'call-cam' && req.method === 'POST') {
      if (room.callSettings && room.callSettings.camera === false && !isAdminOf(room, userId)) return sendJson(res, 403, { error: 'المسؤول قافل الكاميرا في الغرفة دي 🔒' });
      if (!room.callMembers || !room.callMembers.has(userId)) return sendJson(res, 403, { error: 'انت مش في المكالمة' });
      const chunks = []; let size = 0;
      await new Promise((resolve) => {
        req.on('data', (c) => { size += c.length; if (size <= 262144) chunks.push(c); });
        req.on('end', resolve); req.on('error', resolve);
      });
      const u = room.users.get(userId);
      if (!room.camFrames) room.camFrames = new Map();
      const prev = room.camFrames.get(userId);
      room.camFrames.set(userId, { seq: (prev ? prev.seq + 1 : 1), buf: Buffer.concat(chunks), name: u ? u.name : 'ضيف', memberId: u ? u.memberId : '', time: Date.now() });
      notifyRoom(room);
      return sendJson(res, 200, { ok: true });
    }
    if (sub === 'call-cam' && req.method === 'GET') {
      const memberId = url.searchParams.get('memberId') || '';
      let frame = null;
      if (room.camFrames) for (const c of room.camFrames.values()) if (c.memberId === memberId) frame = c;
      if (!frame) return sendJson(res, 404, { error: 'مفيش كاميرا' });
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' });
      return res.end(frame.buf);
    }
    // Shared tasks checklist
    if (req.method === 'POST' && sub === 'tasks') {
      const body = await readJson(req, 16 * 1024).catch(() => ({}));
      if (!room.tasks) room.tasks = [];
      const me = room.users.get(userId);
      if (body.action === 'add') {
        const text = String(body.text || '').trim().slice(0, 200);
        if (!text) return sendJson(res, 400, { error: 'اكتب المهمة الأول' });
        room.tasks.push({ id: crypto.randomUUID().slice(0, 8), text, done: false, by: me ? me.name : 'ضيف', doneBy: '', time: Date.now() });
      } else if (body.action === 'toggle') {
        const t = room.tasks.find(x => x.id === body.id);
        if (t) { t.done = !t.done; t.doneBy = t.done ? (me ? me.name : 'ضيف') : ''; }
      } else if (body.action === 'delete') {
        room.tasks = room.tasks.filter(x => x.id !== body.id);
      } else if (body.action === 'clear-done') {
        room.tasks = room.tasks.filter(x => !x.done);
      }
      touch(room, userId);
      return sendJson(res, 200, { ok: true, tasks: room.tasks });
    }
    // Quick poll
    if (req.method === 'POST' && sub === 'poll') {
      const body = await readJson(req, 16 * 1024).catch(() => ({}));
      const me = room.users.get(userId);
      if (body.action === 'create') {
        const question = String(body.question || '').trim().slice(0, 200);
        const options = (Array.isArray(body.options) ? body.options : []).map(o => String(o).trim().slice(0, 80)).filter(Boolean).slice(0, 6);
        if (!question || options.length < 2) return sendJson(res, 400, { error: 'اكتب سؤال واختيارين على الأقل' });
        room.poll = { question, by: me ? me.name : 'ضيف', options: options.map(text => ({ text, votes: new Set() })) };
      } else if (body.action === 'vote' && room.poll) {
        const idx = parseInt(body.index, 10);
        room.poll.options.forEach(o => o.votes.delete(userId));
        if (room.poll.options[idx]) room.poll.options[idx].votes.add(userId);
      } else if (body.action === 'end') {
        room.poll = null;
      }
      touch(room, userId);
      return sendJson(res, 200, { ok: true });
    }
    // Screen annotation strokes (normalized points, fade after 6s)
    if (req.method === 'POST' && sub === 'annotate') {
      const body = await readJson(req, 64 * 1024).catch(() => ({}));
      const points = (Array.isArray(body.points) ? body.points : []).slice(0, 200).map(p => [Math.max(0, Math.min(1, Number(p[0]) || 0)), Math.max(0, Math.min(1, Number(p[1]) || 0))]);
      if (points.length < 2) return sendJson(res, 400, { error: 'ارسم خط الأول' });
      const me = room.users.get(userId);
      if (!room.annotations) room.annotations = [];
      room.annotations = room.annotations.filter(a => Date.now() - a.time < 6000);
      room.annotations.push({ id: crypto.randomUUID().slice(0, 8), points, color: String(body.color || '#ff3355').slice(0, 16), name: me ? me.name : 'ضيف', time: Date.now() });
      notifyRoom(room);
      return sendJson(res, 200, { ok: true });
    }
    // Meeting timer
    if (req.method === 'POST' && sub === 'timer') {
      const body = await readJson(req, 16 * 1024).catch(() => ({}));
      const me = room.users.get(userId);
      if (body.action === 'set') {
        const mins = Math.max(1, Math.min(480, parseInt(body.minutes, 10) || 0));
        room.timer = { endsAt: Date.now() + mins * 60000, label: String(body.label || 'الاجتماع').slice(0, 60), by: me ? me.name : 'ضيف' };
      } else if (body.action === 'clear') {
        room.timer = null;
      }
      touch(room, userId);
      return sendJson(res, 200, { ok: true });
    }
    // Admin call controls: enable/disable call, camera, screen share for the room
    if (req.method === 'POST' && sub === 'call-settings') {
      if (!isAdminOf(room, userId)) return sendJson(res, 403, { error: 'بس مسؤول الغرفة يقدر يتحكم في المكالمة' });
      const body = await readJson(req, 16 * 1024).catch(() => ({}));
      if (!room.callSettings) room.callSettings = { call: true, camera: true, screen: true };
      ['call', 'camera', 'screen'].forEach(k => { if (body[k] !== undefined) room.callSettings[k] = !!body[k]; });
      touch(room, userId);
      return sendJson(res, 200, { ok: true, callSettings: room.callSettings });
    }
    // Typing indicator (expires by itself after 4s)
    if (req.method === 'POST' && sub === 'typing') {
      const u = room.users.get(userId);
      if (!room.typing) room.typing = new Map();
      room.typing.set(userId, { name: u ? u.name : 'ضيف', avatar: u ? (u.avatar || '') : '', until: Date.now() + 6000 });
      notifyRoom(room);
      return sendJson(res, 200, { ok: true });
    }
    // Pin / unpin a message — admin only (messageId null = unpin)
    if (req.method === 'POST' && sub === 'pin') {
      if (!isAdminOf(room, userId)) return sendJson(res, 403, { error: 'بس مسؤول الغرفة يقدر يثبت رسالة' });
      const body = await readJson(req, 64 * 1024).catch(() => ({}));
      if (!body.messageId) { room.pinnedMessageId = null; return sendJson(res, 200, { ok: true, pinned: null }); }
      const msg = room.messages.find(mm => mm.id === String(body.messageId));
      if (!msg) return sendJson(res, 404, { error: 'الرسالة مش موجودة' });
      room.pinnedMessageId = msg.id;
      touch(room, userId);
      return sendJson(res, 200, { ok: true, pinned: msg.id });
    }
    // Download a voice message
    if (req.method === 'GET' && sub.startsWith('voice/')) {
      const id = sub.split('/')[1];
      const v = room.voices.get(id);
      if (!v) return sendJson(res, 404, { error: 'الريكورد مش موجود' });
      return serveBuffer(req, res, v.buffer, v.type);
    }
    // Legacy shared text (kept for old clients; new UI uses /messages)
    if (req.method === 'POST' && sub === 'text') {
      const body = await readJson(req, 64 * 1024);
      room.text = String(body.text || '').slice(0, 5000);
      room.textUpdatedAt = Date.now();
      const noteUser = room.users.get(userId);
      room.textUpdatedBy = noteUser ? noteUser.name : 'ضيف';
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
      if (tooBig) return sendJson(res, 413, { error: `الملف أكبر من الحد المسموح بيه (${MAX_FILE_MB} ميجا)` });
      if (roomStorageBytes(room) + size > MAX_ROOM_BYTES) return sendJson(res, 413, { error: `مساحة الغرفة خلصت (${MAX_ROOM_MB} ميجا) — امسح ملفات قديمة الأول يا دولي` });
      const id = crypto.randomUUID();
      const uploader = room.users.get(userId);
      const fileExpireSec = cleanExpireSec(req.headers['x-expire-sec']);
      room.files.set(id, { id, name: fileName.slice(0, 200), type: fileType, size, buffer: Buffer.concat(chunks), uploadedAt: Date.now(), expiresAt: fileExpireSec ? Date.now() + fileExpireSec * 1000 : null, uploadedBy: uploader ? uploader.name : 'ضيف', uploadedByAvatar: uploader ? (uploader.avatar || '') : '', uploadedByColor: uploader ? (uploader.color || avatarColor(uploader.name)) : avatarColor('ضيف') });
      touch(room, userId);
      console.log(`[upload] ${code} — ${fileName} (${size} bytes)`);
      return sendJson(res, 201, { ok: true, id, size });
    }
    // Download ALL room files as one ZIP
    if (req.method === 'GET' && sub === 'files.zip') {
      const files = [...room.files.values()].filter(f => f.buffer);
      if (!files.length) return sendJson(res, 404, { error: 'مفيش ملفات في الغرفة' });
      const zip = buildZip(files);
      touch(room, userId, true);
      res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': zip.length, 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(room.name + '.zip')}` });
      return res.end(zip);
    }
    // Download a file
    if (req.method === 'GET' && sub.startsWith('files/')) {
      const id = sub.split('/')[1];
      const file = room.files.get(id);
      if (!file) return sendJson(res, 404, { error: 'الملف مش موجود' });
      touch(room, userId, true);
      const inline = url.searchParams.get('inline') === '1';
      return serveBuffer(req, res, file.buffer, file.type || 'application/octet-stream', {
        'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(file.name)}`,
      });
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
      if (room.callMembers) room.callMembers.delete(userId);
      const body = await readJson(req).catch(() => ({}));
      const uid = body.userId || userId;
      const entry = uid ? room.users.get(uid) : null;
      if (entry) entry.lastSeen = Date.now() - 120000; // offline now, membership kept for return
      if (isAdminOf(room, uid) && !anyAdminOnline(room, uid) && !room.adminLeftAt) {
        // Last admin left: 10-minute grace for an admin to return, then the room is wiped
        room.adminLeftAt = Date.now();
      }
      room.lastActivity = Date.now();
      notifyRoom(room);
      return sendJson(res, 200, { ok: true, graceEndsAt: room.adminLeftAt ? room.adminLeftAt + ADMIN_GRACE_MS : null });
    }
    // End session NOW — admin only; deletes the room, its text and ALL files immediately
    if (req.method === 'POST' && sub === 'end') {
      if (!isAdminOf(room, userId)) return sendJson(res, 403, { error: 'بس مسؤول الغرفة هو اللي يقدر يقفل الجلسة ويمسحها' });
      deleteRoom(code, 'session ended by admin');
      return sendJson(res, 200, { ok: true, deleted: true });
    }

    return sendJson(res, 404, { error: 'not found' });
  } catch (e) {
    console.error(e);
    if (!res.headersSent) sendJson(res, 500, { error: 'حصلت مشكلة في السيرفر' });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`AirForShare Unlimited running on http://${HOST}:${PORT} (max file ${MAX_FILE_MB} MB, files live in RAM only)`);
});

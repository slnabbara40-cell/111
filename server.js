const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { promisify } = require('util');
const { WebSocketServer } = require('ws');
const scrypt = promisify(crypto.scrypt);

const PORT = process.env.PORT || 3000;
const DATA = path.join(__dirname, 'data');
const UPLOADS = path.join(DATA, 'uploads');
const DB = path.join(DATA, 'db.json');
const MAX_FILE = 100 * 1024 * 1024;     // أقصى حجم للملف
const MAX_TOTAL = 2 * 1024 * 1024 * 1024; // أقصى مساحة لكل الملفات
const MAX_ROOMS = 100;
const KEEP = 500;                        // عدد الرسائل المحفوظة لكل غرفة
const MEDIA = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp',
  'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov',
  'audio/webm': 'weba', 'audio/ogg': 'ogg', 'audio/mp4': 'm4a', 'audio/mpeg': 'mp3'
};
const BY_EXT = Object.fromEntries(Object.entries(MEDIA).map(([m, e]) => [e, m]));

fs.mkdirSync(UPLOADS, { recursive: true });
let rooms = Object.create(null);
try { Object.assign(rooms, JSON.parse(fs.readFileSync(DB, 'utf8'))); }
catch (e) { if (e.code !== 'ENOENT') { fs.renameSync(DB, DB + '.broken'); console.error('db تالفة، تم حفظ نسخة منها'); } }

// ---------- الحفظ ----------
let saveTimer;
function saveNow() {
  clearTimeout(saveTimer); saveTimer = null;
  fs.writeFileSync(DB + '.tmp', JSON.stringify(rooms));
  fs.renameSync(DB + '.tmp', DB);
}
const save = () => { saveTimer ||= setTimeout(saveNow, 1000); };
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { saveNow(); process.exit(0); });

// ---------- الملفات ----------
let total = 0;
const pending = new Map();  // رفع لم يتحول لرسالة بعد
{
  const used = new Set(Object.values(rooms).flatMap(r => r.msgs.map(m => m.file)).filter(Boolean));
  for (const f of fs.readdirSync(UPLOADS)) {
    const p = path.join(UPLOADS, f);
    if (used.has(f)) total += fs.statSync(p).size; else fs.rmSync(p, { force: true });
  }
}
function removeFile(name) {
  if (!name) return;
  const p = path.join(UPLOADS, name);
  try { total -= fs.statSync(p).size; fs.rmSync(p); } catch {}
}
setInterval(() => {
  for (const [id, u] of pending) if (Date.now() - u.time > 600000) { pending.delete(id); removeFile(u.name); }
}, 60000);

const sessions = new Map(); // مفتاح الرفع -> اتصال

function json(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function handleUpload(req, res, url) {
  const ws = sessions.get(req.headers['x-session']);
  if (!ws) return json(res, 401, { error: 'auth' });
  const id = url.searchParams.get('id') || '';
  const offset = Number(url.searchParams.get('offset'));
  const size = Number(url.searchParams.get('size'));
  const mime = url.searchParams.get('type') || '';
  if (!/^[a-f0-9]{32}$/.test(id)) return json(res, 400, { error: 'bad' });
  if (!(Number.isInteger(size) && size > 0 && size <= MAX_FILE)) return json(res, 413, { error: 'tooBig' });
  const role = rooms[ws.room]?.members[ws.uid];
  if (!role || role.muted || (rooms[ws.room].adminsOnly && role.role === 'member')) return json(res, 403, { error: 'muted' });

  let u = pending.get(id);
  if (!u) {
    if (offset !== 0) return json(res, 409, { error: 'bad' });
    const mine = [...pending.values()].filter(x => x.uid === ws.uid).length;
    const reserved = [...pending.values()].reduce((n, x) => n + x.size - x.got, 0);
    if (mine >= 10 || total + reserved + size > MAX_TOTAL) return json(res, 507, { error: 'full' });
    u = { uid: ws.uid, name: id + '.' + (MEDIA[mime] || 'bin'), size, got: 0, mime: MEDIA[mime] ? mime : 'application/octet-stream', time: Date.now() };
    fs.writeFileSync(path.join(UPLOADS, u.name), '', { flag: 'wx' });
    pending.set(id, u);
  }
  if (u.uid !== ws.uid || u.busy || u.done || offset !== u.got) return json(res, 409, { error: 'bad' });

  u.busy = true;
  const chunks = [];
  let len = 0;
  req.on('data', c => {
    len += c.length;
    if (len > 2 * 1024 * 1024 || u.got + len > u.size) return req.destroy();
    chunks.push(c);
  });
  req.on('close', () => { if (!req.complete) u.busy = false; });
  req.on('end', () => {
    fs.appendFile(path.join(UPLOADS, u.name), Buffer.concat(chunks), err => {
      u.busy = false;
      if (err) return json(res, 500, { error: 'bad' });
      u.got += len; total += len; u.time = Date.now();
      u.done = u.got === u.size;
      json(res, 200, { got: u.got, file: u.done ? u.name : null });
    });
  });
}

// يدعم Range حتى يشتغل الفيديو والصوت على كل الأجهزة
function serveFile(req, res, name) {
  if (!/^[a-f0-9]{32}\.[a-z0-9]+$/.test(name)) return res.writeHead(404).end();
  const file = path.join(UPLOADS, name);
  fs.stat(file, (err, st) => {
    if (err) return res.writeHead(404).end();
    const type = BY_EXT[name.split('.')[1]];
    const h = {
      'Content-Type': type || 'application/octet-stream',
      'Accept-Ranges': 'bytes', 'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=86400'
    };
    if (!type) h['Content-Disposition'] = 'attachment';
    let start = 0, end = st.size - 1, code = 200;
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (m && (m[1] || m[2])) {
      if (m[1]) { start = Number(m[1]); if (m[2]) end = Math.min(Number(m[2]), end); }
      else start = Math.max(st.size - Number(m[2]), 0);
      if (start > end) return res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }).end();
      code = 206; h['Content-Range'] = `bytes ${start}-${end}/${st.size}`;
    }
    h['Content-Length'] = end - start + 1;
    res.writeHead(code, h);
    fs.createReadStream(file, { start, end }).on('error', () => res.destroy()).pipe(res);
  });
}

const STATIC = {
  '/': ['index.html', 'text/html'], '/style.css': ['style.css', 'text/css'],
  '/app.js': ['app.js', 'text/javascript'], '/i18n.js': ['i18n.js', 'text/javascript']
};
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (req.method === 'POST' && url.pathname === '/upload') return handleUpload(req, res, url);
  if (url.pathname.startsWith('/files/')) return serveFile(req, res, url.pathname.slice(7));
  const s = STATIC[url.pathname];
  if (!s) return res.writeHead(404).end();
  res.writeHead(200, {
    'Content-Type': s[1] + '; charset=utf-8', 'Cache-Control': 'no-cache',
    'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; connect-src 'self' ws: wss:"
  });
  fs.createReadStream(path.join(__dirname, 'public', s[0])).pipe(res);
});

// ---------- WebSocket ----------
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 16 * 1024, perMessageDeflate: false });
const send = (ws, o) => ws.readyState === 1 && ws.send(JSON.stringify(o));
const inRoom = key => [...wss.clients].filter(c => c.room === key);
function broadcast(key, o, except) {
  const data = JSON.stringify(o);
  for (const c of wss.clients) if (c.room === key && c !== except && c.readyState === 1) c.send(data);
}
const rank = role => ({ owner: 3, mod: 2, member: 1 }[role] || 0);

function sendMembers(key) {
  const r = rooms[key];
  if (!r) return;
  const online = new Set(inRoom(key).map(c => c.uid));
  const list = Object.entries(r.members).map(([id, m]) => ({ id, name: m.name, role: m.role, muted: !!m.muted, read: m.read || 0, online: online.has(id) }));
  for (const c of inRoom(key))
    send(c, { t: 'members', list, banned: rank(r.members[c.uid]?.role) >= 2 ? Object.entries(r.banned).map(([id, name]) => ({ id, name })) : [] });
}
const settings = r => ({ t: 'settings', title: r.title, locked: !!r.locked, adminsOnly: !!r.adminsOnly, pin: r.pin || 0 });

function addMsg(key, msg) {
  const r = rooms[key];
  msg.id = ++r.seq; msg.time = Date.now();
  r.msgs.push(msg);
  while (r.msgs.length > KEEP) removeFile(r.msgs.shift().file);
  broadcast(key, { t: 'msg', m: msg });
  save();
}

function leave(ws) {
  const key = ws.room;
  if (!key) return;
  ws.room = null;
  sessions.delete(ws.session);
  sendMembers(key);
}

let created = 0;
setInterval(() => { created = 0; for (const r of Object.values(rooms)) r.fails = 0; }, 60000);

async function enter(ws, m) {
  const title = String(m.room || '').trim().slice(0, 30);
  const key = title.toLowerCase();
  const name = String(m.name || '').trim().slice(0, 24);
  const pass = String(m.pass || '').slice(0, 100);
  const fail = code => send(ws, { t: 'err', code, fatal: true });
  if (title.length < 2 || !name || pass.length < 4) return fail('input');

  if (m.t === 'create') {
    if (rooms[key]) return fail('exists');
    if (++created > 10 || Object.keys(rooms).length >= MAX_ROOMS) return fail('slow');
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = (await scrypt(pass, salt, 32)).toString('hex');
    if (rooms[key]) return fail('exists');
    rooms[key] = { title, salt, hash, seq: 0, msgs: [], members: {}, banned: {} };
    rooms[key].members[ws.uid] = { name, role: 'owner' };
  } else {
    const r = rooms[key];
    if (!r) return fail('noroom');
    if ((r.fails || 0) > 20) return fail('slow');
    const hash = await scrypt(pass, r.salt, 32);
    if (!crypto.timingSafeEqual(hash, Buffer.from(r.hash, 'hex'))) { r.fails = (r.fails || 0) + 1; return fail('pass'); }
  }
  const r = rooms[key];
  if (!r || ws.readyState !== 1) return;
  if (r.banned[ws.uid]) return fail('banned');
  let me = r.members[ws.uid];
  if (!me && r.locked) return fail('locked');
  if (Object.entries(r.members).some(([id, x]) => id !== ws.uid && x.name.toLowerCase() === name.toLowerCase())) return fail('name');
  const isNew = !me;
  me = r.members[ws.uid] = { ...me, name, role: me?.role || 'member' };

  leave(ws);
  ws.room = key;
  ws.session = crypto.randomBytes(24).toString('hex');
  sessions.set(ws.session, ws);
  send(ws, { t: 'joined', you: ws.uid, session: ws.session, msgs: r.msgs.slice(-200) });
  send(ws, settings(r));
  sendMembers(key);
  if (isNew && me.role !== 'owner') addMsg(key, { sys: 'join', who: name });
  save();
}

function handle(ws, m) {
  const key = ws.room, r = rooms[key];
  const me = r?.members[ws.uid];
  if (!me) return;
  const admin = rank(me.role) >= 2;
  const find = id => r.msgs.find(x => x.id === id);
  const changed = msg => { broadcast(key, { t: 'update', m: msg }); save(); };

  switch (m.t) {
    case 'typing': return broadcast(key, { t: 'typing', name: me.name }, ws);
    case 'read': {
      const seq = Math.min(Number(m.seq) || 0, r.seq);
      if (seq > (me.read || 0)) { me.read = seq; broadcast(key, { t: 'read', user: ws.uid, seq }); save(); }
      return;
    }
    case 'msg': {
      const cid = String(m.cid || '').slice(0, 40);
      if (!cid) return;
      if (r.msgs.some(x => x.cid === cid && x.uid === ws.uid)) return send(ws, { t: 'ack', cid });
      if (me.muted || (r.adminsOnly && !admin)) return send(ws, { t: 'err', code: 'muted', cid });
      const msg = { cid, uid: ws.uid, name: me.name };
      if (typeof m.file === 'string') {
        const id = m.file.split('.')[0], u = pending.get(id);
        if (!u || !u.done || u.uid !== ws.uid || u.name !== m.file) return send(ws, { t: 'err', code: 'failed', cid });
        pending.delete(id);
        Object.assign(msg, { file: u.name, mime: u.mime, size: u.size, fname: String(m.fname || 'file').slice(0, 100) });
        if (u.mime.startsWith('audio/') && Array.isArray(m.wave)) {
          msg.wave = m.wave.slice(0, 48).map(n => Math.max(0, Math.min(100, Math.round(Number(n)) || 0)));
          msg.dur = Math.max(0, Math.min(3600, Number(m.dur) || 0));
        }
      } else if (typeof m.text === 'string' && m.text.trim()) msg.text = m.text.slice(0, 4000);
      else return;
      if (find(m.reply)) msg.reply = m.reply;
      return addMsg(key, msg);
    }
    case 'edit': {
      const x = find(m.id);
      if (!x || x.uid !== ws.uid || !x.text || me.muted || typeof m.text !== 'string' || !m.text.trim()) return;
      x.text = m.text.slice(0, 4000); x.edited = true;
      return changed(x);
    }
    case 'del': {
      const x = find(m.id);
      if (!x || x.sys || x.deleted) return;
      if (x.uid !== ws.uid && !(admin && rank(me.role) > rank(r.members[x.uid]?.role))) return;
      removeFile(x.file);
      for (const k of ['text', 'file', 'mime', 'size', 'fname', 'wave', 'dur', 'reply', 'reacts', 'edited']) delete x[k];
      x.deleted = true;
      if (r.pin === x.id) { r.pin = 0; broadcast(key, settings(r)); }
      return changed(x);
    }
    case 'react': {
      const x = find(m.id);
      if (!x || x.sys || x.deleted || !['👍', '❤️', '😂', '😮', '😢', '🙏'].includes(m.e)) return;
      x.reacts ||= {};
      if (x.reacts[ws.uid] === m.e) delete x.reacts[ws.uid]; else x.reacts[ws.uid] = m.e;
      return changed(x);
    }
    case 'role': case 'kick': case 'ban': case 'mute': {
      const target = Object.hasOwn(r.members, m.user) ? r.members[m.user] : null;
      if (!admin || !target || rank(me.role) <= rank(target.role)) return;
      if (m.t === 'role') {
        if (me.role !== 'owner' || !['mod', 'member'].includes(m.role)) return;
        target.role = m.role;
        addMsg(key, { sys: m.role === 'mod' ? 'mod' : 'unmod', who: target.name });
      } else if (m.t === 'mute') target.muted = !!m.on;
      else {
        if (m.t === 'ban') r.banned[m.user] = target.name;
        delete r.members[m.user];
        for (const c of inRoom(key)) if (c.uid === m.user) { send(c, { t: 'kicked', code: m.t === 'ban' ? 'banned' : 'kicked' }); leave(c); }
        addMsg(key, { sys: m.t, who: target.name });
      }
      save();
      return sendMembers(key);
    }
    case 'unban':
      if (!admin) return;
      delete r.banned[m.user]; save();
      return sendMembers(key);
    case 'pin': {
      if (!admin) return;
      const x = find(m.id);
      r.pin = x && !x.deleted ? x.id : 0;
      broadcast(key, settings(r)); return save();
    }
    case 'set':
      if (me.role !== 'owner') return;
      if (typeof m.locked === 'boolean') r.locked = m.locked;
      if (typeof m.adminsOnly === 'boolean') r.adminsOnly = m.adminsOnly;
      if (typeof m.pass === 'string' && m.pass.length >= 4) {
        const salt = crypto.randomBytes(16).toString('hex');
        return scrypt(m.pass.slice(0, 100), salt, 32).then(h => {
          r.salt = salt; r.hash = h.toString('hex'); save();
          send(ws, { t: 'passok' });
        });
      }
      broadcast(key, settings(r)); return save();
    case 'clear':
      if (me.role !== 'owner') return;
      r.msgs.forEach(x => removeFile(x.file));
      r.msgs = []; r.pin = 0; save();
      broadcast(key, { t: 'cleared' });
      return broadcast(key, settings(r));
    case 'delroom':
      if (me.role !== 'owner') return;
      r.msgs.forEach(x => removeFile(x.file));
      delete rooms[key]; save();
      for (const c of inRoom(key)) { send(c, { t: 'kicked', code: 'roomDeleted' }); c.room = null; sessions.delete(c.session); }
  }
}

wss.on('connection', ws => {
  ws.alive = true; ws.tokens = 30; ws.last = Date.now();
  ws.on('pong', () => { ws.alive = true; });
  ws.on('error', () => {});
  ws.on('message', async raw => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== 'object') return;
    try {
      if (m.t === 'ping') return send(ws, { t: 'pong', at: m.at });
      if (m.t === 'hello') {
        if (!ws.uid && /^[a-f0-9]{32}$/.test(m.token)) ws.uid = crypto.createHash('sha256').update(m.token).digest('hex').slice(0, 20);
        return;
      }
      if (!ws.uid) return;
      // حماية من الإغراق
      const now = Date.now();
      ws.tokens = Math.min(30, ws.tokens + (now - ws.last) / 250); ws.last = now;
      if (!['read', 'typing'].includes(m.t) && --ws.tokens < 0) return send(ws, { t: 'err', code: 'slow', cid: m.cid });
      if (m.t === 'join' || m.t === 'create') {
        if (ws.busy) return;
        ws.busy = true;
        try { await enter(ws, m); } finally { ws.busy = false; }
      } else if (m.t === 'leave') leave(ws);
      else await handle(ws, m);
    } catch (e) { console.error(e); }
  });
  ws.on('close', () => leave(ws));
});

setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) { ws.terminate(); continue; }
    ws.alive = false; ws.ping();
  }
}, 25000);

server.listen(PORT, '0.0.0.0', () => console.log(`\n  الشات يعمل على المنفذ ${PORT}\n  أنشئ الغرف من داخل الموقع\n`));

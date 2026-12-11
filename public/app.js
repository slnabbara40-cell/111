const $ = id => document.getElementById(id);
const store = {
  get: (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set: (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} }
};
const hex = n => [...crypto.getRandomValues(new Uint8Array(n))].map(b => b.toString(16).padStart(2, '0')).join('');
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const icon = name => {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'), u = document.createElementNS(s.namespaceURI, 'use');
  s.setAttribute('class', 'i'); u.setAttribute('href', '#i-' + name); s.append(u); return s;
};
const btn = (cls, text, fn) => { const b = el('button', cls, text); b.type = 'button'; b.onclick = fn; return b; };
const colorOf = s => `hsl(${[...s].reduce((n, c) => (n * 31 + c.codePointAt(0)) % 360, 7)} 55% 45%)`;

let token = store.get('token');
if (!token) store.set('token', token = hex(16));
const prefs = Object.assign({ lang: (navigator.language || 'ar').slice(0, 2), theme: 'auto', color: '#0f8a5f', wall: 'dots', bubble: 'normal', fs: 15, sound: true, notify: false, enter: true }, store.get('prefs', {}));
if (!LANGS[prefs.lang]) prefs.lang = 'en';
const T = k => LANGS[prefs.lang].split('|')[KEYS.indexOf(k) + 1] || k;

let ws, creds = null, mode = 'join', myId, session, retry = 300, inside = false;
let members = [], banned = [], room = {}, replyTo = null, editing = null, unread = 0, sentRead = 0;
const items = new Map();   // cid -> {m, el}
const outbox = new Map();  // رسائل لم يؤكدها السيرفر
const byId = id => [...items.values()].find(x => x.m.id === id);
const me = () => members.find(m => m.id === myId) || { role: 'member' };
const isAdmin = () => me().role !== 'member';
const emit = o => ws?.readyState === 1 && (ws.send(JSON.stringify(o)), true);

// ---------- المظهر واللغة ----------
function apply() {
  const d = document.documentElement;
  d.lang = prefs.lang;
  d.dir = ['ar', 'ur', 'fa'].includes(prefs.lang) ? 'rtl' : 'ltr';
  d.dataset.theme = prefs.theme === 'auto' ? (matchMedia('(prefers-color-scheme:dark)').matches ? 'dark' : 'light') : prefs.theme;
  d.dataset.wall = prefs.wall; d.dataset.bubble = prefs.bubble;
  d.style.setProperty('--accent', prefs.color);
  d.style.setProperty('--fs', prefs.fs + 'px');
  document.querySelectorAll('[data-t]').forEach(e => e.textContent = T(e.dataset.t));
  document.querySelectorAll('[data-p]').forEach(e => e.placeholder = T(e.dataset.p));
  $('go').firstChild.textContent = T(mode);
  document.title = T('app');
}
function setPref(k, v) {
  prefs[k] = v; store.set('prefs', prefs); apply();
  if (k === 'lang') { redraw(); header(); document.querySelectorAll('.lang').forEach(s => s.value = v); }
}
function langSelect(s = el('select', 'lang')) {
  for (const [code, v] of Object.entries(LANGS)) s.append(new Option(v.split('|')[0], code));
  s.value = prefs.lang; s.onchange = () => { setPref('lang', s.value); if (!$('panel').hidden) panel(); };
  return s;
}
matchMedia('(prefers-color-scheme:dark)').onchange = apply;

let toastTimer;
function toast(t) { $('toast').textContent = t; $('toast').hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => $('toast').hidden = true, 2500); }

// ---------- الدخول ----------
document.querySelectorAll('.tabs button').forEach(b => b.onclick = () => {
  mode = b.dataset.mode;
  document.querySelectorAll('.tabs button').forEach(x => x.classList.toggle('on', x === b));
  $('err').textContent = ''; apply();
});
function loading(on) {
  $('go').disabled = on;
  $('go').replaceChildren(on ? el('i', 'spin') : el('span', '', T(mode)));
}
$('form').onsubmit = e => {
  e.preventDefault();
  creds = { t: mode, name: $('name').value.trim(), room: $('room').value.trim(), pass: $('pass').value };
  store.set('name', creds.name);
  $('err').textContent = ''; loading(true);
  if (!emit(creds)) connect(true);
};
function recent() {
  $('recent').replaceChildren(...store.get('recent', []).map(r => btn('btn', r, () => { $('room').value = r; $('pass').focus(); })));
}
function toLobby(message) {
  creds = null; inside = false; session = null; outbox.clear(); items.clear(); members = []; replyTo = editing = null;
  if (recorder) stopRec(false);
  for (const id of ['chat', 'panel', 'menu', 'viewer', 'context']) $(id).hidden = true;
  $('list').replaceChildren(); $('text').value = '';
  $('lobby').hidden = false; $('err').textContent = message || ''; loading(false); recent();
}
$('leave').onclick = () => { emit({ t: 'leave' }); toLobby(); };

// ---------- الاتصال ----------
function connect() {
  if (ws && ws.readyState <= 1) return;
  ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
  ws.onopen = () => { emit({ t: 'hello', token }); if (creds) emit(creds); ping(); };
  ws.onmessage = e => onMessage(JSON.parse(e.data));
  ws.onclose = () => {
    signal(null);
    if (inside) $('sub').textContent = T('reconnect');
    else if (creds) { creds = null; loading(false); $('err').textContent = T('reconnect'); }
    setTimeout(connect, retry); retry = Math.min(retry * 2, 4000);
  };
}
const ping = () => emit({ t: 'ping', at: performance.now() });
setInterval(ping, 3000);
function signal(ms) {
  const n = ms == null ? 0 : ms < 60 ? 4 : ms < 150 ? 3 : ms < 300 ? 2 : 1;
  const s = $('signal');
  s.querySelectorAll('i').forEach((b, i) => b.classList.toggle('on', i < n));
  s.querySelector('small').textContent = ms == null ? '' : Math.round(ms) + 'ms';
  s.style.color = n >= 3 ? '#2bb673' : n === 2 ? '#e8a317' : '#e0474c';
}

function onMessage(m) {
  switch (m.t) {
    case 'pong': return signal(performance.now() - m.at);
    case 'joined': {
      retry = 300; inside = true; myId = m.you; session = m.session; sentRead = 0;
      creds.t = 'join';
      $('lobby').hidden = true; $('chat').hidden = false; loading(false); $('pass').value = '';
      items.clear(); $('list').replaceChildren();
      m.msgs.forEach(x => add(x));
      outbox.forEach(o => { if (o.local.text && !items.has(o.cid)) add(o.local); emit(o.wire); });
      store.set('recent', [creds.room, ...store.get('recent', []).filter(r => r !== creds.room)].slice(0, 5));
      return bottom();
    }
    case 'msg': {
      const mine = m.m.uid === myId, stick = atBottom();
      add(m.m);
      if (mine || stick) bottom(); else if (!m.m.sys) { unread++; badge(); }
      if (!mine && !m.m.sys) alertUser(m.m);
      return markRead();
    }
    case 'update': add(m.m); items.forEach(x => { if (x.m.reply === m.m.id) paint(x); }); return pinbar();
    case 'ack': outbox.delete(m.cid); return ticks();
    case 'members': members = m.list; banned = m.banned; header(); ticks(); composer(); if (!$('panel').hidden) panel(); return;
    case 'read': { const x = members.find(a => a.id === m.user); if (x) x.read = m.seq; return ticks(); }
    case 'settings': room = m; header(); pinbar(); composer(); if (!$('panel').hidden) panel(); return;
    case 'typing': $('sub').textContent = m.name + ' ' + T('typing'); clearTimeout(header.t); header.t = setTimeout(header, 1500); return;
    case 'cleared': items.clear(); return $('list').replaceChildren();
    case 'passok': return toast(T('copied'));
    case 'kicked': return toLobby(T(m.code === 'banned' ? 'youBanned' : m.code));
    case 'err': {
      if (m.fatal) return toLobby(T('e_' + m.code));
      if (m.cid && outbox.has(m.cid) && m.code !== 'slow') { outbox.delete(m.cid); items.get(m.cid)?.el.remove(); items.delete(m.cid); }
      if (m.cid && m.code === 'slow') setTimeout(() => outbox.has(m.cid) && emit(outbox.get(m.cid).wire), 2000);
      return toast(T(m.code === 'slow' ? 'e_slow' : m.code));
    }
  }
}

function header() {
  if (!inside) return;
  $('title').textContent = room.title || '';
  $('roomAvatar').textContent = (room.title || '?')[0].toUpperCase();
  $('sub').textContent = members.filter(m => m.online).length + ' ' + T('online');
}
function composer() {
  const off = me().muted || (room.adminsOnly && !isAdmin());
  for (const id of ['text', 'attach', 'emojiBtn', 'action']) $(id).disabled = off;
  $('text').placeholder = T(off ? 'muted' : 'type');
}
function pinbar() {
  const x = room.pin && byId(room.pin);
  $('pinbar').hidden = !x;
  if (x) { $('pinbar').querySelector('span').textContent = summary(x.m); $('pinbar').onclick = () => jump(room.pin); }
}

// ---------- الرسائل ----------
const summary = m => m.deleted ? T('deleted') : m.text || (m.mime?.startsWith('audio/') ? '🎤 ' + T('voice') : '📎 ' + (m.fname || T('photo')));
const atBottom = () => { const l = $('list'); return l.scrollHeight - l.scrollTop - l.clientHeight < 90; };
const bottom = () => { const l = $('list'); l.scrollTop = l.scrollHeight; };
const badge = () => $('bottom').querySelector('b').textContent = unread || '';
$('bottom').onclick = bottom;
$('list').onscroll = () => { const b = atBottom(); $('bottom').hidden = b; if (b) { unread = 0; badge(); markRead(); } };
function markRead() {
  if (document.hidden || !inside || !atBottom()) return;
  const max = Math.max(0, ...[...items.values()].map(x => x.m.id || 0));
  if (max > sentRead && emit({ t: 'read', seq: max })) sentRead = max;
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) { document.title = T('app'); markRead(); if (inside) connect(); } });
function jump(id) {
  const x = byId(id);
  if (!x) return;
  x.el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  x.el.classList.add('flash'); setTimeout(() => x.el.classList.remove('flash'), 1200);
}

function linkify(node, text) {
  node.replaceChildren(...text.split(/(https?:\/\/[^\s]+)/g).map((part, i) => {
    if (i % 2 === 0) return part;
    const a = el('a', '', part); a.href = part; a.target = '_blank'; a.rel = 'noopener noreferrer'; return a;
  }));
}

function add(m) {
  const key = m.cid || 'sys' + m.id;
  const old = items.get(key);
  if (m.id) outbox.delete(m.cid);
  if (old) {
    // لا نعيد بناء الوسائط حتى لا ينقطع تشغيل الصوت أو الفيديو
    const rebuild = old.m.deleted !== m.deleted || (!old.m.file && m.file);
    old.m = m;
    if (rebuild) { const n = build(m); old.el.replaceWith(n); old.el = n; }
    return paint(old);
  }
  const day = new Date(m.time).toDateString(), list = $('list');
  if (list.lastElementChild?.dataset.day !== day) {
    const now = new Date(), y = new Date(now - 86400000);
    const d = el('div', 'day', day === now.toDateString() ? T('today') : day === y.toDateString() ? T('yesterday') : new Date(m.time).toLocaleDateString(prefs.lang));
    d.dataset.day = day; list.append(d);
  }
  const item = { m, el: build(m) };
  items.set(key, item); list.append(item.el); paint(item);
}

function build(m) {
  const day = new Date(m.time).toDateString();
  if (m.sys) { const s = el('div', 'sys', `${m.who} ${T('sys_' + m.sys)}`); s.dataset.day = day; return s; }
  const box = el('div', 'm' + (m.uid === myId ? ' me' : ''));
  box.dataset.day = day;
  if (m.uid !== myId) { const w = el('div', 'who', m.name); w.style.color = colorOf(m.name); box.append(w); }
  if (m.reply) box.append(el('div', 'quote'));
  if (m.deleted) box.append(el('div', 'deleted', '🚫 ' + T('deleted')));
  else if (m.file) box.append(media(m));
  else box.append(el('div', 'text'));
  box.append(el('div', 'reacts'), el('div', 'meta'));
  box.oncontextmenu = e => { if (e.target.closest('a,img,video')) return; e.preventDefault(); menu(m.cid); };
  box.ondblclick = e => { if (!e.target.closest('button,.bars,video') && m.id) startReply(items.get(m.cid).m); };
  return box;
}

function paint({ m, el: box }) {
  if (m.sys) return;
  const q = box.querySelector('.quote');
  if (q) {
    const x = byId(m.reply);
    q.textContent = x ? `${x.m.name}: ${summary(x.m)}` : '…';
    q.onclick = () => jump(m.reply);
  }
  const t = box.querySelector('.text');
  if (t && t.dataset.v !== m.text) { t.dataset.v = m.text; linkify(t, m.text || ''); }
  const counts = {};
  Object.values(m.reacts || {}).forEach(e => counts[e] = (counts[e] || 0) + 1);
  box.querySelector('.reacts').replaceChildren(...Object.entries(counts).map(([e, n]) => btn('', e + ' ' + n, () => emit({ t: 'react', id: m.id, e }))));
  const meta = box.querySelector('.meta'), more = btn('more', '⋯', () => menu(m.cid));
  meta.replaceChildren(more);
  if (store.get('stars', []).some(s => s.key === creds?.room + ':' + m.id)) meta.append('⭐');
  if (m.edited) meta.append(T('edited'));
  meta.append(new Date(m.time).toLocaleTimeString(prefs.lang, { hour: '2-digit', minute: '2-digit' }));
  if (m.uid === myId && !m.deleted) meta.append(tick(m));
}
function tick(m) {
  const span = el('span', 'tick');
  const others = members.filter(x => x.id !== myId), seen = others.filter(x => x.read >= m.id).length;
  if (!m.id) span.append(icon('clock'));
  else { span.append(icon(seen ? 'checks' : 'check')); if (seen && seen === others.length) span.className += ' read'; }
  return span;
}
const ticks = () => items.forEach(x => { const t = x.el.querySelector('.tick'); if (t) t.replaceWith(tick(x.m)); });
function redraw() {
  const all = [...items.values()].map(x => x.m);
  if (!inside) return;
  items.clear(); $('list').replaceChildren(); all.forEach(add); bottom();
}

// ---------- الوسائط ----------
const size = n => n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.ceil(n / 1024) + ' KB';
const clock = s => Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0');
function media(m) {
  const src = '/files/' + m.file;
  if (m.mime.startsWith('audio/')) return voice(m, src);
  if (m.mime === 'application/octet-stream') {
    const a = el('a', 'doc'), info = el('span');
    a.href = src; a.download = m.fname;
    info.append(el('div', '', m.fname), el('small', '', size(m.size)));
    a.append(icon('file'), info); return a;
  }
  const wrap = el('div', 'media loading'), img = m.mime.startsWith('image/');
  const x = el(img ? 'img' : 'video');
  const done = () => { const stick = atBottom(); wrap.classList.remove('loading'); if (stick) bottom(); };
  if (img) { x.onload = done; x.onclick = () => { $('viewer').firstChild.src = src; $('viewer').hidden = false; }; }
  else { x.controls = true; x.preload = 'metadata'; x.playsInline = true; x.onloadedmetadata = done; }
  x.onerror = () => wrap.classList.remove('loading');
  x.src = src; wrap.append(x); return wrap;
}
$('viewer').onclick = () => $('viewer').hidden = true;

let playing = null;
function voice(m, src) {
  const wrap = el('div', 'voice'), bars = el('div', 'bars'), time = el('small', '', clock(m.dur || 0));
  const wave = m.wave?.length ? m.wave : Array.from({ length: 48 }, (_, i) => 25 + (i * 37 % 60));
  wave.forEach(v => { const b = el('i'); b.style.height = Math.max(8, v) + '%'; bars.append(b); });
  const audio = new Audio(); audio.preload = 'none'; audio.src = src;
  const play = btn('round', null, () => audio.paused ? audio.play().catch(() => toast(T('failed'))) : audio.pause());
  play.append(icon('play'));
  const length = () => isFinite(audio.duration) && audio.duration ? audio.duration : m.dur || 1;
  const draw = () => {
    const p = audio.currentTime / length();
    [...bars.children].forEach((b, i) => b.classList.toggle('on', i / bars.children.length < p));
    time.textContent = clock(audio.paused && !audio.currentTime ? m.dur || 0 : audio.currentTime);
  };
  let frame;
  const loop = () => { draw(); frame = requestAnimationFrame(loop); };
  audio.onplay = () => { if (playing && playing !== audio) playing.pause(); playing = audio; play.replaceChildren(icon('pause')); loop(); };
  audio.onpause = () => { cancelAnimationFrame(frame); play.replaceChildren(icon('play')); draw(); };
  audio.onended = () => { audio.currentTime = 0; draw(); };
  bars.onclick = e => {
    const r = bars.getBoundingClientRect(), p = (e.clientX - r.left) / r.width;
    const seek = () => { audio.currentTime = p * length(); draw(); };
    if (audio.readyState) seek(); else { audio.addEventListener('loadedmetadata', seek, { once: true }); audio.load(); }
  };
  const rate = btn('rate', '1×', () => {
    const n = audio.playbackRate >= 2 ? 1 : audio.playbackRate + .5;
    audio.defaultPlaybackRate = audio.playbackRate = n; rate.textContent = n + '×';
  });
  wrap.append(play, bars, time, rate); return wrap;
}

// ---------- الإرسال ----------
function post(data, cid = hex(16)) {
  const wire = { t: 'msg', cid, ...data };
  const local = { cid, uid: myId, name: me().name, time: Date.now(), text: data.text, reply: data.reply };
  outbox.set(cid, { cid, wire, local });
  if (data.text) { add(local); bottom(); }
  emit(wire);
}
function sendText() {
  const text = $('text').value.trim();
  if (!text) return;
  if (editing) emit({ t: 'edit', id: editing, text });
  else post({ text, reply: replyTo });
  $('text').value = ''; clearContext(); grow(); $('text').focus();
}
function startReply(m) { editing = null; replyTo = m.id; showContext(`${m.name}: ${summary(m)}`); }
function showContext(t) { $('context').querySelector('span').textContent = t; $('context').hidden = false; $('text').focus(); }
function clearContext() { replyTo = editing = null; $('context').hidden = true; }
$('contextX').onclick = () => { if (editing) $('text').value = ''; clearContext(); grow(); };

let lastTyping = 0;
function grow() {
  const t = $('text'); t.style.height = 'auto'; t.style.height = Math.min(t.scrollHeight + 2, 120) + 'px';
  $('action').replaceChildren(icon(t.value.trim() ? 'send' : 'mic'));
}
$('text').oninput = () => { grow(); if (Date.now() - lastTyping > 1200) { lastTyping = Date.now(); emit({ t: 'typing' }); } };
$('text').onkeydown = e => { if (e.key === 'Enter' && prefs.enter && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendText(); } };
$('action').onclick = () => $('text').value.trim() ? sendText() : startRec();

'😀 😂 🤣 😊 😍 🥰 😘 😎 🤩 🥳 😅 😉 🙂 🤔 🤫 😴 😢 😭 😡 🤯 😱 🥺 😇 🤗 👍 👎 👏 🙏 🤝 💪 👌 ✌️ 👋 🤲 ❤️ 🧡 💛 💚 💙 💜 🖤 💔 🔥 ✨ ⭐ 🎉 🎁 🌹 ☕ 🍕 ⚽ 🚗 ✈️ 🌙 ☀️ ✅ ❌ ❓ 💯 🇦🇪'.split(' ').forEach(e =>
  $('emojis').append(btn('', e, () => { const t = $('text'); t.setRangeText(e, t.selectionStart, t.selectionEnd, 'end'); grow(); })));
$('emojiBtn').onclick = () => $('emojis').hidden = !$('emojis').hidden;

// ---------- رفع الملفات مع دائرة التقدم ----------
async function upload(blob, extra = {}) {
  if (!inside) return;
  if (!blob.size) return;
  if (blob.size > 100 * 1024 * 1024) return toast(T('tooBig'));
  const id = hex(16), type = blob.type.split(';')[0], reply = replyTo, ctrl = new AbortController(), roomAt = creds.room;
  clearContext();
  const box = el('div', 'm me upload'), ring = el('div', 'ring'), pct = el('small', '', '0%');
  const x = btn('', null, () => ctrl.abort()); x.append(icon('x')); ring.append(x);
  box.dataset.day = new Date().toDateString();
  box.append(ring, el('span', '', blob.name || T('voice')), pct);
  $('list').append(box); bottom();
  try {
    let file;
    for (let offset = 0; offset < blob.size; offset += 1048576) {
      const q = new URLSearchParams({ id, offset, size: blob.size, type });
      const r = await fetch('/upload?' + q, { method: 'POST', signal: ctrl.signal, headers: { 'x-session': session }, body: blob.slice(offset, offset + 1048576) });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error);
      file = data.file;
      const p = Math.round(data.got / blob.size * 100) + '%';
      ring.style.setProperty('--p', p); pct.textContent = p;
    }
    if (creds?.room === roomAt) post({ file, fname: blob.name, reply, ...extra });
  } catch (err) {
    if (err.name !== 'AbortError') toast(T({ tooBig: 'tooBig', muted: 'muted', full: 'e_full' }[err.message] || 'failed'));
  }
  box.remove();
}
async function uploadAll(files) { for (const f of files) await upload(f); }
$('attach').onclick = () => $('file').click();
$('file').onchange = () => { uploadAll([...$('file').files]); $('file').value = ''; };
document.addEventListener('paste', e => { if (inside && e.clipboardData.files.length) uploadAll([...e.clipboardData.files]); });
document.addEventListener('dragover', e => e.preventDefault());
document.addEventListener('drop', e => { e.preventDefault(); if (inside && !$('action').disabled) uploadAll([...e.dataTransfer.files]); });

// ---------- تسجيل الصوت بموجات حية ----------
let recorder = null, rec = {}, starting = false;
async function startRec() {
  if (recorder || starting) return;
  starting = true;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    if (!inside) return stream.getTracks().forEach(t => t.stop());
    const mimeType = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus'].find(t => MediaRecorder.isTypeSupported(t));
    const r = new MediaRecorder(stream, mimeType ? { mimeType } : {});
    const ac = new AudioContext(), an = ac.createAnalyser(), data = new Uint8Array(an.fftSize);
    ac.createMediaStreamSource(stream).connect(an);
    const state = rec = { chunks: [], levels: [], start: Date.now(), send: false };
    r.ondataavailable = e => e.data.size && state.chunks.push(e.data);
    r.onstop = () => {
      stream.getTracks().forEach(t => t.stop()); ac.close();
      if (!state.send) return;
      const step = state.levels.length / 48;
      const wave = state.levels.length ? Array.from({ length: 48 }, (_, i) => Math.max(...state.levels.slice(Math.floor(i * step), Math.floor(i * step) + Math.ceil(step) || undefined), 0)) : [];
      upload(new Blob(state.chunks, { type: r.mimeType || mimeType }), { wave, dur: state.dur });
    };
    r.start(); recorder = r;
    $('composer').hidden = true; $('recorder').hidden = false;
    const canvas = $('live'); canvas.width = canvas.clientWidth;
    const g = canvas.getContext('2d');
    state.timer = setInterval(() => {
      an.getByteTimeDomainData(data);
      const rms = Math.sqrt(data.reduce((n, v) => n + (v - 128) ** 2, 0) / data.length);
      state.levels.push(Math.min(100, Math.round(rms * 3)));
      const secs = (Date.now() - state.start) / 1000;
      $('recTime').textContent = clock(secs);
      g.clearRect(0, 0, canvas.width, canvas.height); g.fillStyle = prefs.color;
      state.levels.slice(-Math.floor(canvas.width / 5)).forEach((v, i) => { const h = Math.max(3, v * .4); g.fillRect(i * 5, 20 - h / 2, 3, h); });
      if (secs >= 300) stopRec(true);
    }, 80);
  } catch { toast(T('micError')); }
  finally { starting = false; }
}
function stopRec(send) {
  rec.send = send; rec.dur = (Date.now() - rec.start) / 1000;
  clearInterval(rec.timer); recorder.stop(); recorder = null;
  $('recorder').hidden = true; $('composer').hidden = false;
}
$('recCancel').onclick = () => stopRec(false);
$('recSend').onclick = () => stopRec(true);

// ---------- قائمة الرسالة ----------
function menu(cid) {
  const m = items.get(cid)?.m;
  if (!m || !m.id || m.sys) return;
  const box = $('menu').firstChild, close = () => $('menu').hidden = true;
  box.replaceChildren();
  const item = (label, fn, cls = '') => box.append(btn(cls, label, () => { close(); fn(); }));
  const stars = store.get('stars', []), key = creds.room + ':' + m.id, starred = stars.some(s => s.key === key);
  if (!m.deleted) {
    const emo = el('div', 'emo');
    ['👍', '❤️', '😂', '😮', '😢', '🙏'].forEach(e => emo.append(btn('', e, () => { close(); emit({ t: 'react', id: m.id, e }); })));
    box.append(emo);
    item(T('reply'), () => startReply(m));
    if (m.text) item(T('copy'), () => copy(m.text));
    if (m.text && m.uid === myId) item(T('edit'), () => { replyTo = null; editing = m.id; $('text').value = m.text; showContext('✏️ ' + m.text); grow(); });
    item(T(starred ? 'unstar' : 'star'), () => {
      store.set('stars', starred ? stars.filter(s => s.key !== key) : [...stars, { key, name: m.name, text: summary(m) }].slice(-100));
      paint(items.get(cid));
    });
    if (isAdmin()) item(T(room.pin === m.id ? 'unpin' : 'pin'), () => emit({ t: 'pin', id: room.pin === m.id ? 0 : m.id }));
    const rank = id => ({ owner: 3, mod: 2 }[members.find(x => x.id === id)?.role] || 1);
    if (m.uid === myId || (isAdmin() && rank(myId) > rank(m.uid))) item(T('del'), () => confirm(T('confirm')) && emit({ t: 'del', id: m.id }), 'danger');
  }
  $('menu').hidden = !box.children.length;
}
$('menu').onclick = e => { if (e.target === $('menu')) $('menu').hidden = true; };
function copy(text) { navigator.clipboard.writeText(text).then(() => toast(T('copied')), () => prompt(T('copy'), text)); }

// ---------- الإعدادات ----------
function group(title, ...kids) { const g = el('div', 'group'); g.append(el('h3', '', title), ...kids); return g; }
function row(label, control) { const r = el('label', 'row'); r.append(el('span', '', label), control); return r; }
function select(key, options) {
  const s = el('select');
  options.forEach(([v, l]) => s.append(new Option(l, v)));
  s.value = prefs[key]; s.onchange = () => setPref(key, key === 'fs' ? +s.value : s.value);
  return s;
}
function check(value, fn) { const c = el('input'); c.type = 'checkbox'; c.checked = value; c.onchange = () => fn(c.checked); return c; }
function panel() {
  const body = $('panelBody'), scroll = body.scrollTop, mine = me();
  if (document.activeElement?.id === 'newPass') return;
  body.replaceChildren();

  const list = group(`${T('members')} (${members.length})`);
  const rank = { owner: 3, mod: 2, member: 1 };
  [...members].sort((a, b) => b.online - a.online || rank[b.role] - rank[a.role]).forEach(u => {
    const box = el('div', 'member'), top = el('div', 'row'), av = el('div', 'avatar', u.name[0].toUpperCase());
    av.style.background = colorOf(u.name);
    top.append(av, el('b', '', u.name + (u.id === myId ? ` (${T('you')})` : '')), el('span', 'badge', T(u.role)));
    if (u.online) top.append(el('span', 'online', '●'));
    if (u.muted) top.append('🔇');
    box.append(top);
    if (isAdmin() && rank[mine.role] > rank[u.role]) {
      const acts = el('div', 'row');
      if (mine.role === 'owner') acts.append(btn('btn', T(u.role === 'mod' ? 'removeMod' : 'makeMod'), () => emit({ t: 'role', user: u.id, role: u.role === 'mod' ? 'member' : 'mod' })));
      acts.append(
        btn('btn', T(u.muted ? 'unmute' : 'mute'), () => emit({ t: 'mute', user: u.id, on: !u.muted })),
        btn('btn danger', T('kick'), () => confirm(T('confirm')) && emit({ t: 'kick', user: u.id })),
        btn('btn danger', T('ban'), () => confirm(T('confirm')) && emit({ t: 'ban', user: u.id })));
      box.append(acts);
    }
    list.append(box);
  });
  body.append(list);

  body.append(btn('primary', '🔗 ' + T('invite'), () => copy(location.origin + '/#' + encodeURIComponent(room.title))));

  if (isAdmin() && banned.length) body.append(group(T('banned'), ...banned.map(b => row(b.name, btn('btn', T('unban'), () => emit({ t: 'unban', user: b.id }))))));

  if (mine.role === 'owner') {
    const pass = el('input'); pass.id = 'newPass'; pass.type = 'password'; pass.minLength = 4;
    body.append(group(T('roomAdmin'),
      row(T('lockRoom'), check(room.locked, v => emit({ t: 'set', locked: v }))),
      row(T('adminsOnly'), check(room.adminsOnly, v => emit({ t: 'set', adminsOnly: v }))),
      row(T('changePass'), pass),
      btn('btn', T('save'), () => { if (pass.value.length < 4) return toast(T('e_input')); emit({ t: 'set', pass: pass.value }); creds.pass = pass.value; pass.value = ''; }),
      btn('btn danger', T('clearChat'), () => confirm(T('confirm')) && emit({ t: 'clear' })),
      btn('btn danger', T('deleteRoom'), () => confirm(T('confirm')) && emit({ t: 'delroom' }))));
  }

  const colors = el('div', 'row');
  ['#0f8a5f', '#2481cc', '#7b5cff', '#d6336c', '#e8590c', '#c92a2a', '#0c8599', '#495057'].forEach(c => {
    const s = btn('swatch' + (prefs.color === c ? ' on' : ''), '', () => { setPref('color', c); panel(); });
    s.style.background = c; colors.append(s);
  });
  body.append(group(T('appearance'),
    row(T('theme'), select('theme', [['auto', T('auto')], ['light', T('light')], ['dark', T('dark')]])),
    el('span', '', T('color')), colors,
    row(T('wallpaper'), select('wall', [['none', '▢'], ['dots', '⠿'], ['lines', '▨'], ['glow', '✨']])),
    row(T('bubbles'), select('bubble', [['normal', '◖◗'], ['square', '■'], ['round', '●']])),
    row(T('fontSize'), select('fs', [[13, 'A-'], [15, 'A'], [17, 'A+'], [20, 'A++']]))));

  body.append(group(T('settings'),
    row(T('language'), langSelect()),
    row(T('sound'), check(prefs.sound, v => setPref('sound', v))),
    row(T('notify'), check(prefs.notify, async v => {
      if (v && (!('Notification' in window) || await Notification.requestPermission() !== 'granted')) v = false;
      setPref('notify', v); panel();
    })),
    row(T('enterSend'), check(prefs.enter, v => setPref('enter', v)))));

  const stars = store.get('stars', []).filter(s => s.key.startsWith(creds.room + ':'));
  if (stars.length) body.append(group('⭐ ' + T('starred'), ...stars.map(s => btn('quote', `${s.name}: ${s.text}`, () => { $('panel').hidden = true; jump(+s.key.split(':').pop()); }))));
  body.scrollTop = scroll;
}
$('settingsBtn').onclick = () => { $('panel').hidden = false; panel(); };
$('panelX').onclick = () => $('panel').hidden = true;
$('panel').onclick = e => { if (e.target === $('panel')) $('panel').hidden = true; };

// ---------- البحث ----------
$('searchBtn').onclick = () => { const s = $('search'); s.hidden = !s.hidden; s.value = ''; s.oninput(); if (!s.hidden) s.focus(); };
$('search').oninput = () => {
  const q = $('search').value.toLowerCase();
  items.forEach(x => x.el.hidden = !!q && !(x.m.text || x.m.fname || '').toLowerCase().includes(q));
  document.querySelectorAll('.day').forEach(d => d.hidden = !!q);
};

// ---------- التنبيهات ----------
let audioCtx;
function alertUser(m) {
  if (prefs.sound) {
    try {
      audioCtx ||= new AudioContext();
      const o = audioCtx.createOscillator(), g = audioCtx.createGain(), t = audioCtx.currentTime;
      o.frequency.value = 880; g.gain.setValueAtTime(.08, t); g.gain.exponentialRampToValueAtTime(.001, t + .15);
      o.connect(g).connect(audioCtx.destination); o.start(t); o.stop(t + .15);
    } catch {}
  }
  if (document.hidden) {
    document.title = '💬 ' + T('app');
    if (prefs.notify) try { new Notification(m.name, { body: summary(m), tag: 'chat' }); } catch {}
  }
}

langSelect(document.querySelector('.lang'));
$('name').value = store.get('name', '');
try { $('room').value = decodeURIComponent(location.hash.slice(1)); } catch {}
apply(); recent(); connect();

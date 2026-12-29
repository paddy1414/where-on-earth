/**
 * Where on Earth server: serves the game and runs multiplayer rooms.
 * The server keeps each round's answer, times every guess and does the scoring,
 * so players only learn where a round was once it is revealed. No npm packages needed.
 *
 *   node server.js --port 7790
 *   MAPS_KEY=AIza... node server.js     (hands your Google Maps key to the page)
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createScores } from './scores.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, 'public');
const args = process.argv.slice(2);
let port = parseInt(process.env.PORT, 10) || 7790;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--port' && args[i + 1]) {
    const n = parseInt(args[i + 1], 10);
    if (Number.isInteger(n) && n > 0 && n < 65536) port = n;
  }
}
// Home Assistant add-on settings live in /data/options.json; MAPS_KEY in the environment wins.
function addonOption(name) {
  try { return JSON.parse(fs.readFileSync(process.env.WOE_OPTIONS || '/data/options.json', 'utf8'))[name]; } catch { return undefined; }
}
const MAPS_KEY = String(process.env.MAPS_KEY || addonOption('maps_key') || '').trim();
const GRACE_MS = Number(process.env.WOE_GRACE_MS ?? 1500); // time for everyone's panorama to load before the clock starts
const LATE_MS = 1500;                                        // network allowance after the buzzer
const AWAY_MS = Number(process.env.WOE_AWAY_MS ?? 15000);    // how long a dropped player keeps their place
const MAX_ROOMS = 300, MAX_PLAYERS = 8, MAX_BODY = 16 * 1024;
const CODE_RE = /^[A-Z0-9]{5}$/;
const TIMES = [0, 30, 60, 120, 180], ROUNDS = [3, 5, 10];

const PLACES = JSON.parse(fs.readFileSync(path.join(PUBLIC, 'places.json'), 'utf8'));
const COUNTRIES = PLACES.countries;
const BY = Object.fromEntries(COUNTRIES.map(c => [c.cc, c]));
const REGIONS = new Set(['world', 'eu', 'am', 'as', 'af', ...COUNTRIES.map(c => 'c:' + c.cc)]);

const rooms = new Map();
const scores = createScores(process.env.WOE_DATA || path.join(ROOT, 'data'));

// ------------------------------------------------------------------ helpers
const hav = (a, b) => {
  const R = 6371, r = Math.PI / 180, dl = (b.lat - a.lat) * r, dn = (b.lng - a.lng) * r;
  const h = Math.sin(dl / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dn / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};
const codesFor = reg => reg === 'world' ? COUNTRIES.map(c => c.cc) : reg.startsWith('c:') ? [reg.slice(2)] : COUNTRIES.filter(c => c.r === reg).map(c => c.cc);
const scaleCache = new Map();
function regionScale(reg) {
  if (reg === 'world') return 2000;
  if (scaleCache.has(reg)) return scaleCache.get(reg);
  let a = 90, b = -90, c = 180, d = -180;
  for (const k of codesFor(reg)) for (const t of PLACES.towns[k]) { a = Math.min(a, t[1]); b = Math.max(b, t[1]); c = Math.min(c, t[2]); d = Math.max(d, t[2]); }
  const s = Math.max(40, hav({ lat: a, lng: c }, { lat: b, lng: d }) / 4);
  scaleCache.set(reg, s);
  return s;
}
const newId = () => crypto.randomBytes(12).toString('hex');
function newCode() {
  const A = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  for (;;) { const c = [...crypto.randomBytes(5)].map(b => A[b % A.length]).join(''); if (!rooms.has(c)) return c; }
}
const cleanName = (s, d) => (String(s || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 16)) || d;
const num = v => typeof v === 'number' && Number.isFinite(v);
const httpError = (status, msg) => Object.assign(new Error(msg), { status });

function send(res, status, body, type = 'text/plain; charset=utf-8', extra = {}) {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', ...extra });
  res.end(body);
}
const json = (res, status, obj) => send(res, status, JSON.stringify(obj), 'application/json; charset=utf-8');
function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > MAX_BODY) { reject(httpError(413, 'Too much data.')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { reject(httpError(400, 'Bad JSON.')); } });
    req.on('error', reject);
  });
}
/**
 * Who is playing, when the request came through the game hub: { id, name }, otherwise null. This port can be
 * reached directly too, so the hub's headers only count with the secret it gave this process.
 */
function hubUser(req) {
  const want = Buffer.from(process.env.HUB_SECRET || ''), got = Buffer.from(String(req.headers['x-hub-secret'] || ''));
  if (!want.length || want.length !== got.length || !crypto.timingSafeEqual(want, got)) return null;
  const id = String(req.headers['x-hub-user-id'] || ''), name = String(req.headers['x-hub-user'] || '');
  return /^[a-f0-9]{8,64}$/.test(id) && /^[A-Za-z0-9_]{3,16}$/.test(name) ? { id, name } : null;
}
function auth(room, uid, token) {
  if (!uid || !room.tokens[uid] || room.tokens[uid] !== token) throw httpError(403, 'You are not in this game.');
  return uid;
}

// ------------------------------------------------------------------ rooms
function makeRoom(name, solo, user) {
  const uid = newId(), token = newId(), code = newCode();
  const room = {
    code, solo: !!solo, hostUid: uid, phase: 'lobby', error: '',
    settings: { region: 'world', time: 60, move: true, rounds: 5 },
    players: [{ uid, name: user?.name || cleanName(name, 'Host'), account: user?.id || null, total: 0, leftAt: null }],
    tokens: { [uid]: token }, clients: new Map(), touched: Date.now(),
    i: 0, loc: null, startedAt: 0, deadline: 0, guesses: {}, results: null, history: [], timer: null
  };
  rooms.set(code, room);
  return { room, uid, token };
}
const isOnline = (room, uid) => (room.clients.get(uid)?.size || 0) > 0;
const active = room => room.players.filter(p => p.leftAt === null || Date.now() - p.leftAt < AWAY_MS);

function viewFor(room, uid) {
  const v = {
    code: room.code, me: uid, host: room.hostUid, solo: room.solo, phase: room.phase, error: room.error,
    settings: room.settings, mapsKey: MAPS_KEY || null,
    players: room.players.map(p => ({ uid: p.uid, name: p.name, total: p.total, online: isOnline(room, p.uid), guessed: !!room.guesses[p.uid] })),
    round: { i: room.i, n: room.settings.rounds }
  };
  if (room.phase === 'round' || room.phase === 'reveal') v.pano = { pano: room.loc.pano, head: room.loc.head };
  if (room.phase === 'round') { v.startIn = room.startedAt - Date.now(); v.deadlineIn = room.settings.time ? room.deadline - Date.now() : null; }
  if (room.phase === 'reveal') { v.loc = room.loc; v.results = room.results; }
  if (room.phase === 'final') { v.history = room.history; v.placing = room.placings?.[room.players.find(p => p.uid === uid)?.account] || null; }
  return v;
}
function broadcast(room) {
  room.touched = Date.now();
  for (const [uid, set] of room.clients) {
    const data = `data: ${JSON.stringify(viewFor(room, uid))}\n\n`;
    for (const res of set) { try { res.write(data); } catch { /* closed */ } }
  }
}

function startFinding(room) {
  clearTimeout(room.timer);
  room.phase = 'finding'; room.guesses = {}; room.loc = null; room.results = null; room.error = '';
  broadcast(room);
}
function reveal(room) {
  if (room.phase !== 'round') return;
  clearTimeout(room.timer);
  const a = { lat: room.loc.lat, lng: room.loc.lng }, lim = room.settings.time, scale = regionScale(room.settings.region);
  room.results = room.players.map(p => {
    const g = room.guesses[p.uid];
    const guess = g && g.guess ? g.guess : null;
    const d = guess ? hav(guess, a) : null;
    const base = d == null ? 0 : d < 0.1 ? 5000 : 5000 * Math.exp(-d / scale);
    const el = guess ? g.el : null;
    const mult = lim && guess ? 1 - 0.5 * Math.min(1, el / lim) : 1;
    const s = Math.round(base * mult);
    p.total += s;
    return { uid: p.uid, name: p.name, guess, d, el, base: Math.round(base), mult, s, total: p.total };
  });
  room.history.push({ i: room.i, near: room.loc.near, cc: room.loc.cc, results: room.results.map(r => ({ uid: r.uid, s: r.s, d: r.d })) });
  room.phase = 'reveal';
  // Scores count from the last reveal, so leaving before the results screen doesn't dodge a bad game.
  if (room.i === room.settings.rounds - 1) {
    const played = p => room.history.some(h => h.results.some(r => r.uid === p.uid && r.d != null));
    room.placings = scores.record(room.settings, room.players.filter(p => p.account && played(p)).map(p => ({ id: p.account, name: p.name, total: p.total })));
  }
  broadcast(room);
}
function checkAllGuessed(room) {
  if (room.phase !== 'round') return;
  const live = room.players.filter(p => isOnline(room, p.uid));
  if (live.length && live.every(p => room.guesses[p.uid])) reveal(room);
}
function removePlayer(room, uid) {
  room.players = room.players.filter(p => p.uid !== uid);
  delete room.tokens[uid];
  for (const res of room.clients.get(uid) || []) { try { res.end(); } catch { /* closed */ } }
  room.clients.delete(uid);
  if (!room.players.length) { clearTimeout(room.timer); rooms.delete(room.code); return; }
  if (room.hostUid === uid) room.hostUid = room.players[0].uid;
  checkAllGuessed(room);
  broadcast(room);
}

function act(room, uid, b) {
  const isHost = uid === room.hostUid;
  switch (b.type) {
    case 'settings': {
      if (!isHost || room.phase !== 'lobby') throw httpError(409, 'Only the host can change settings in the lobby.');
      const s = room.settings;
      if (REGIONS.has(b.region)) s.region = b.region;
      if (TIMES.includes(b.time)) s.time = b.time;
      if (typeof b.move === 'boolean') s.move = b.move;
      if (ROUNDS.includes(b.rounds)) s.rounds = b.rounds;
      room.error = '';
      break;
    }
    case 'start':
      if (!isHost || (room.phase !== 'lobby' && room.phase !== 'final')) throw httpError(409, 'Only the host can start.');
      room.players.forEach(p => { p.total = 0; });
      room.i = 0; room.history = []; room.placings = null;
      startFinding(room);
      return;
    case 'location': {
      // The host's browser finds a Street View spot (only it can ask Google), then hands it to the server.
      if (!isHost || room.phase !== 'finding' || b.i !== room.i) throw httpError(409, 'Not looking for a location now.');
      const l = b.loc || {};
      if (!num(l.lat) || !num(l.lng) || Math.abs(l.lat) > 90 || Math.abs(l.lng) > 180 || typeof l.pano !== 'string' || l.pano.length > 200 || !BY[l.cc]) throw httpError(400, 'Bad location.');
      room.loc = { pano: l.pano, lat: l.lat, lng: l.lng, cc: l.cc, near: cleanName(l.near, '').slice(0, 60) || BY[l.cc].n, head: num(l.head) ? l.head % 360 : 0 };
      room.phase = 'round';
      room.startedAt = Date.now() + GRACE_MS;
      room.deadline = room.startedAt + room.settings.time * 1000;
      clearTimeout(room.timer);
      if (room.settings.time) room.timer = setTimeout(() => reveal(room), room.deadline - Date.now() + LATE_MS);
      break;
    }
    case 'nolocation':
      if (!isHost || room.phase !== 'finding') throw httpError(409, 'Not looking for a location now.');
      room.phase = 'lobby'; room.error = 'Couldn’t find Street View coverage there. Pick another region and start again.';
      break;
    case 'guess': {
      if (room.phase !== 'round' || b.i !== room.i) throw httpError(409, 'Too late for that round.');
      if (room.guesses[uid]) throw httpError(409, 'You already guessed.');
      const now = Date.now(), lim = room.settings.time;
      if (lim && now > room.deadline + LATE_MS) throw httpError(409, 'Out of time.');
      const g = b.guess;
      const guess = g && num(g.lat) && num(g.lng) && Math.abs(g.lat) <= 90 ? { lat: g.lat, lng: ((g.lng + 540) % 360) - 180 } : null;
      const el = Math.max(0, (now - room.startedAt) / 1000);
      room.guesses[uid] = { guess, el: lim ? Math.min(lim, el) : el };
      broadcast(room);
      checkAllGuessed(room);
      return;
    }
    case 'next':
      if (!isHost || room.phase !== 'reveal') throw httpError(409, 'Only the host can move on.');
      if (room.i < room.settings.rounds - 1) { room.i++; startFinding(room); } else { room.phase = 'final'; broadcast(room); }
      return;
    case 'lobby':
      if (!isHost || room.phase !== 'final') throw httpError(409, 'Only the host can do that.');
      room.phase = 'lobby'; room.players.forEach(p => { p.total = 0; });
      break;
    case 'leave':
      removePlayer(room, uid);
      return;
    default:
      throw httpError(400, 'Unknown action.');
  }
  broadcast(room);
}

// ------------------------------------------------------------------ API
async function handleApi(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean); // api, rooms, CODE, verb
  if (parts[1] === 'health') return json(res, 200, { ok: true, rooms: rooms.size });
  if (parts[1] === 'config') return json(res, 200, { mapsKey: MAPS_KEY || null });
  if (parts[1] === 'leaderboard' && req.method === 'GET') {
    const user = hubUser(req);
    return json(res, 200, user ? { hub: true, boards: scores.list(user.id) } : { hub: false });
  }
  if (parts[1] !== 'rooms') throw httpError(404, 'Not found');

  if (parts.length === 2 && req.method === 'POST') {
    if (rooms.size >= MAX_ROOMS) throw httpError(503, 'The server is full. Try again later.');
    const body = await readJson(req);
    const { room, uid, token } = makeRoom(body.name, body.solo, hubUser(req));
    return json(res, 200, { code: room.code, uid, token });
  }

  const code = String(parts[2] || '').toUpperCase();
  if (!CODE_RE.test(code)) throw httpError(400, 'Game codes are 5 letters or digits.');
  const room = rooms.get(code);
  if (!room) throw httpError(404, 'No game with that code. Check it with the host.');
  const verb = parts[3];

  if (verb === 'events' && req.method === 'GET') {
    const uid = auth(room, url.searchParams.get('uid'), url.searchParams.get('token'));
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write('retry: 2000\n\n');
    if (!room.clients.has(uid)) room.clients.set(uid, new Set());
    room.clients.get(uid).add(res);
    const p = room.players.find(x => x.uid === uid);
    if (p) p.leftAt = null;
    broadcast(room);
    const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* closed */ } }, 20000);
    req.on('close', () => {
      clearInterval(ping);
      room.clients.get(uid)?.delete(res);
      if (!rooms.has(code) || isOnline(room, uid)) return;
      const pl = room.players.find(x => x.uid === uid);
      if (!pl) return;
      pl.leftAt = Date.now();
      checkAllGuessed(room);
      broadcast(room);
      setTimeout(() => { if (rooms.has(code) && pl.leftAt && !isOnline(room, uid) && Date.now() - pl.leftAt >= AWAY_MS) removePlayer(room, uid); }, AWAY_MS + 100);
    });
    return;
  }
  if (req.method !== 'POST') throw httpError(405, 'Use POST.');
  const body = await readJson(req);

  if (verb === 'join') {
    if (body.uid && room.tokens[body.uid] && room.tokens[body.uid] === body.token) return json(res, 200, { code, uid: body.uid, token: body.token, rejoined: true });
    if (room.solo) throw httpError(409, 'That’s a solo game.');
    if (room.phase !== 'lobby') throw httpError(409, 'That game has already started. Ask the host to let you in for the next one.');
    if (room.players.length >= MAX_PLAYERS) throw httpError(409, `That game is full (${MAX_PLAYERS} players).`);
    const uid = newId(), token = newId(), user = hubUser(req);
    room.tokens[uid] = token;
    room.players.push({ uid, name: user?.name || cleanName(body.name, 'Player ' + (room.players.length + 1)), account: user?.id || null, total: 0, leftAt: Date.now() });
    broadcast(room);
    return json(res, 200, { code, uid, token });
  }
  if (verb === 'action') {
    const uid = auth(room, body.uid, body.token);
    act(room, uid, body);
    return json(res, 200, { ok: true });
  }
  throw httpError(404, 'Not found');
}

// ------------------------------------------------------------------ static files
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
const gz = new Map();
function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/') rel = '/index.html';
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC + path.sep)) return send(res, 403, 'Forbidden');
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return send(res, 404, 'Not found');
    const type = MIME[path.extname(file)] || 'application/octet-stream';
    const zip = /\bgzip\b/.test(req.headers['accept-encoding'] || '') && /json|html|javascript|css/.test(type);
    const key = file + ':' + st.mtimeMs;
    if (zip && gz.has(key)) return send(res, 200, req.method === 'HEAD' ? '' : gz.get(key), type, { 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' });
    fs.readFile(file, (e, data) => {
      if (e) return send(res, 500, 'Read error');
      if (!zip) return send(res, 200, req.method === 'HEAD' ? '' : data, type);
      const z = zlib.gzipSync(data); gz.set(key, z);
      send(res, 200, req.method === 'HEAD' ? '' : z, type, { 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' });
    });
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname.startsWith('/api/')) await handleApi(req, res, url);
    else if (req.method === 'GET' || req.method === 'HEAD') serveStatic(req, res, url);
    else send(res, 405, 'Method not allowed');
  } catch (err) {
    const status = err.status || 500;
    if (status === 500) console.error(err);
    if (!res.headersSent) json(res, status, { error: status === 500 ? 'Server error.' : err.message });
  }
});

// Drop rooms nobody has looked at for an hour.
setInterval(() => {
  for (const [code, room] of rooms) if (Date.now() - room.touched > 3600e3 && ![...room.clients.values()].some(s => s.size)) { clearTimeout(room.timer); rooms.delete(code); }
}, 600e3).unref();

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { server.closeAllConnections(); server.close(); process.exit(0); });
  server.listen(port, '0.0.0.0', () => console.log(`Where on Earth running on http://0.0.0.0:${port}${MAPS_KEY ? '' : ' (no MAPS_KEY set: players paste their own key)'}`));
}
export { server, rooms };

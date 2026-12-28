// End-to-end: two players play a full multiplayer game through the HTTP API and live updates.
import { test } from 'node:test';
import assert from 'node:assert/strict';
process.env.WOE_GRACE_MS = '0';
process.env.WOE_OPTIONS = '/nonexistent';
const { server, rooms } = await import('../server.js');

const base = await new Promise(r => server.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${server.address().port}`)));
const post = async (p, b) => { const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }); return { status: r.status, body: await r.json() }; };

// Minimal SSE reader that keeps the latest view and lets a test wait for a condition.
function listen(code, c) {
  const ctl = new AbortController(); const s = { view: null, waiters: [] };
  (async () => {
    const r = await fetch(`${base}/api/rooms/${code}/events?uid=${c.uid}&token=${c.token}`, { signal: ctl.signal });
    const dec = new TextDecoder(); let buf = '';
    try { for await (const chunk of r.body) { buf += dec.decode(chunk, { stream: true }); let i;
      while ((i = buf.indexOf('\n\n')) >= 0) { const ev = buf.slice(0, i); buf = buf.slice(i + 2);
        const line = ev.split('\n').find(l => l.startsWith('data: ')); if (!line) continue;
        s.view = JSON.parse(line.slice(6)); s.waiters = s.waiters.filter(w => !w(s.view)); } } } catch {}
  })();
  s.until = f => new Promise((res, rej) => { if (s.view && f(s.view)) return res(s.view); const t = setTimeout(() => rej(new Error('timeout')), 3000); s.waiters.push(v => f(v) && (clearTimeout(t), res(v), true)); });
  s.close = () => ctl.abort();
  return s;
}

test('full two-player game with speed bonus', async () => {
  const h = await post('/api/rooms', { name: 'Paddy' }); assert.equal(h.status, 200);
  const code = h.body.code, H = { uid: h.body.uid, token: h.body.token };
  const hs = listen(code, H);
  const g = await post(`/api/rooms/${code}/join`, { name: 'Aoife' }); assert.equal(g.status, 200);
  const G = { uid: g.body.uid, token: g.body.token };
  const gs = listen(code, G);
  await hs.until(v => v.players.length === 2 && v.players.every(p => p.online));
  const act = (c, type, x) => post(`/api/rooms/${code}/action`, { ...c, type, ...x });

  assert.equal((await act(G, 'settings', { time: 30 })).status, 409, 'guest cannot change settings');
  assert.equal((await act(H, 'settings', { region: 'c:IE', time: 30, rounds: 3, move: false })).status, 200);
  await gs.until(v => v.settings.region === 'c:IE' && v.settings.rounds === 3);
  assert.equal((await act(H, 'start')).status, 200);
  await gs.until(v => v.phase === 'finding');
  assert.equal((await post(`/api/rooms/${code}/join`, { name: 'Late' })).status, 409, 'no joining mid-game');

  const spots = [{ lat: 53.27, lng: -9.05 }, { lat: 51.9, lng: -8.47 }, { lat: 54.6, lng: -5.93 }];
  for (let i = 0; i < 3; i++) {
    await hs.until(v => v.phase === 'finding' && v.round.i === i);
    assert.equal((await act(H, 'location', { i, loc: { pano: 'p' + i, ...spots[i], cc: 'IE', near: 'Town' + i, head: 10 } })).status, 200);
    const rv = await gs.until(v => v.phase === 'round' && v.round.i === i);
    assert.equal(rv.loc, undefined, 'answer is hidden during the round');
    assert.equal(rv.pano.pano, 'p' + i);
    assert.ok(rv.deadlineIn > 25000 && rv.deadlineIn <= 30000);
    // Host guesses exactly right at once; guest guesses 100 km off.
    assert.equal((await act(H, 'guess', { i, guess: spots[i] })).status, 200);
    assert.equal((await act(H, 'guess', { i, guess: spots[i] })).status, 409, 'one guess per round');
    await gs.until(v => v.players.find(p => p.uid === H.uid).guessed);
    assert.equal((await act(G, 'guess', { i, guess: { lat: spots[i].lat + 0.9, lng: spots[i].lng } })).status, 200);
    const rev = await hs.until(v => v.phase === 'reveal' && v.round.i === i);
    const rh = rev.results.find(r => r.uid === H.uid), rg = rev.results.find(r => r.uid === G.uid);
    assert.equal(rev.loc.lat, spots[i].lat);
    assert.ok(rh.s > 4900, 'perfect instant guess ≈ 5000, got ' + rh.s);
    assert.ok(rg.d > 95 && rg.d < 105 && rg.s < rh.s && rg.s > 0);
    assert.equal((await act(G, 'next')).status, 409, 'only host moves on');
    assert.equal((await act(H, 'next')).status, 200);
  }
  const fin = await gs.until(v => v.phase === 'final');
  assert.equal(fin.history.length, 3);
  const ph = fin.players.find(p => p.uid === H.uid), pg = fin.players.find(p => p.uid === G.uid);
  assert.ok(ph.total > pg.total);
  assert.equal((await act(H, 'lobby')).status, 200);
  await gs.until(v => v.phase === 'lobby' && v.players.every(p => p.total === 0));
  hs.close(); gs.close();
});

test('timer runs out: no-guess scores 0, slow guess keeps less', async () => {
  const h = await post('/api/rooms', { name: 'A' }); const code = h.body.code, H = { uid: h.body.uid, token: h.body.token };
  const hs = listen(code, H);
  const g = await post(`/api/rooms/${code}/join`, { name: 'B' }); const G = { uid: g.body.uid, token: g.body.token };
  const gs = listen(code, G);
  await hs.until(v => v.players.length === 2 && v.players.every(p => p.online));
  const act = (c, type, x) => post(`/api/rooms/${code}/action`, { ...c, type, ...x });
  await act(H, 'settings', { region: 'c:IE', time: 30 });
  await act(H, 'start'); await hs.until(v => v.phase === 'finding');
  await act(H, 'location', { i: 0, loc: { pano: 'x', lat: 53, lng: -8, cc: 'IE', near: 'X' } });
  await hs.until(v => v.phase === 'round');
  const room = rooms.get(code);
  room.startedAt -= 20000; room.deadline -= 20000;            // pretend 20 s have passed
  await act(H, 'guess', { i: 0, guess: { lat: 53, lng: -8 } });
  room.deadline = Date.now() - 2000; clearTimeout(room.timer); // buzzer went 2 s ago, past the 1.5 s allowance
  const { status } = await act(G, 'guess', { i: 0, guess: { lat: 53, lng: -8 } });
  assert.equal(status, 409, 'guess after the buzzer is refused');
  gs.close();                                                  // guest drops: everyone online has guessed
  const rev = await hs.until(v => v.phase === 'reveal');
  const rh = rev.results.find(r => r.uid === H.uid), rg = rev.results.find(r => r.uid === G.uid);
  assert.ok(rh.el >= 19.5 && rh.el <= 21, 'elapsed ≈ 20 s, got ' + rh.el);
  assert.ok(Math.abs(rh.mult - (1 - 0.5 * rh.el / 30)) < 1e-9);
  assert.ok(rh.s < 5000 && rh.s > 3000);
  assert.equal(rg.s, 0); assert.equal(rg.guess, null);
  hs.close();
});

test('bad input is refused', async () => {
  assert.equal((await post('/api/rooms/ZZZZZ/join', { name: 'x' })).status, 404);
  assert.equal((await post('/api/rooms/bad!/join', {})).status, 400);
  const h = await post('/api/rooms', { name: '<b>x</b>' });
  const r = await post(`/api/rooms/${h.body.code}/action`, { uid: h.body.uid, token: 'wrong', type: 'start' });
  assert.equal(r.status, 403);
  const v = rooms.get(h.body.code); assert.ok(!/[<>]/.test(v.players[0].name));
  const s = await fetch(base + '/../server.js'); assert.notEqual(s.status, 200);
  const idx = await fetch(base + '/'); assert.equal(idx.status, 200);
  server.closeAllConnections(); server.close();
});

// The leaderboard: played through the API as the game hub would forward it.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'woe-'));
Object.assign(process.env, { WOE_GRACE_MS: '0', WOE_OPTIONS: '/nonexistent', WOE_DATA: data, HUB_SECRET: 's3cret' });
const { server, rooms } = await import('../server.js');
const { createScores } = await import('../scores.js');
const base = await new Promise(r => server.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${server.address().port}`)));
after(() => { server.closeAllConnections(); server.close(); fs.rmSync(data, { recursive: true, force: true }); });

const as = (name, id, secret = 's3cret') => ({ 'X-Hub-User': name, 'X-Hub-User-Id': id, 'X-Hub-Secret': secret });
const PADDY = as('Paddy', 'aaaaaaaaaaaaaaaa'), AOIFE = as('Aoife', 'bbbbbbbbbbbbbbbb');
const post = async (p, b, headers = {}) => { const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(b) }); return { status: r.status, body: await r.json() }; };
const board = async h => (await fetch(base + '/api/leaderboard', { headers: h })).json();
const until = async f => { for (let i = 0; i < 200; i++) { if (f()) return; await new Promise(r => setTimeout(r, 10)); } throw new Error('timeout'); };
const HERE = { lat: 53.27, lng: -9.05 };

/** Play a 3-round game in Ireland. offs: each player's miss in degrees, or null to never guess. */
async function play(players, offs, settings = {}, finish = true) {
  const seats = []; let code;
  for (const h of players) {
    const r = await post(code ? `/api/rooms/${code}/join` : '/api/rooms', { name: 'Fake name', solo: players.length === 1 }, h);
    assert.equal(r.status, 200); code = r.body.code; seats.push({ uid: r.body.uid, token: r.body.token });
    fetch(`${base}/api/rooms/${code}/events?uid=${r.body.uid}&token=${r.body.token}`).then(async s => { for await (const _ of s.body); }).catch(() => {});
  }
  const room = rooms.get(code), act = (s, type, x) => post(`/api/rooms/${code}/action`, { ...s, type, ...x });
  await until(() => room.clients.size === players.length);
  await act(seats[0], 'settings', { region: 'c:IE', time: 0, rounds: 3, ...settings }); await act(seats[0], 'start');
  for (let i = 0; i < 3; i++) {
    await act(seats[0], 'location', { i, loc: { pano: 'p', ...HERE, cc: 'IE', near: 'Galway' } });
    for (const [k, s] of seats.entries()) await act(s, 'guess', { i, guess: offs[k] == null ? null : { lat: HERE.lat + offs[k], lng: HERE.lng } });
    assert.equal(room.phase, 'reveal');
    if (i < 2 || finish) await act(seats[0], 'next');
  }
  return room;
}

test('finished games go on the board for their settings', async () => {
  assert.deepEqual(await board(PADDY), { hub: true, boards: [] });
  const room = await play([PADDY, AOIFE], [0, 0.5]);
  assert.deepEqual(room.players.map(p => p.name), ['Paddy', 'Aoife'], 'names come from the hub, not the browser');
  assert.deepEqual(room.placings, { aaaaaaaaaaaaaaaa: { best: true, rank: 1 }, bbbbbbbbbbbbbbbb: { best: true, rank: 2 } });
  await play([PADDY], [1]);
  const { boards: [b, ...rest] } = await board(AOIFE);
  assert.equal(rest.length, 0); assert.deepEqual([b.region, b.time, b.move, b.rounds], ['c:IE', 0, true, 3]);
  const [p, a] = b.players;
  assert.deepEqual([p.name, p.best, p.games, p.wins, p.multi, p.me], ['Paddy', 15000, 2, 1, 1, false], 'the solo game counts, but not as a win');
  assert.ok(p.avg < p.best);
  assert.deepEqual([a.name, a.rank, a.games, a.wins, a.multi, a.me], ['Aoife', 2, 1, 0, 1, true]);
  assert.ok(!JSON.stringify(b).includes('aaaaaaaa'), 'hub ids are not sent out');
  await play([AOIFE], [0], { move: false });
  assert.equal((await board(PADDY)).boards.length, 2, 'other settings, other board');
});

test('quitting after the last reveal still counts, never guessing does not', async () => {
  const games = async n => (await board(PADDY)).boards.find(b => b.move).players.find(p => p.name === n).games;
  const p = await games('Paddy'), a = await games('Aoife');
  await play([PADDY, AOIFE], [2, null], {}, false);
  assert.equal(await games('Paddy'), p + 1); assert.equal(await games('Aoife'), a);
});

test('one person in two tabs counts once and wins nothing', async () => {
  const CIARA = as('Ciara', 'cccccccccccccccc');
  await play([CIARA, CIARA], [1, 0]);
  const c = (await board(CIARA)).boards.find(b => b.move).players.find(x => x.me);
  assert.deepEqual([c.games, c.best, c.multi, c.wins], [1, 15000, 0, 0]);
});

test('without the hub nothing is recorded or shown', async () => {
  const before = JSON.stringify(await board(PADDY));
  await play([{}], [0]); await play([as('Paddy', 'aaaaaaaaaaaaaaaa', 'wrong!')], [0]);
  assert.equal(JSON.stringify(await board(PADDY)), before);
  assert.deepEqual(await board({}), { hub: false });
  assert.deepEqual(await board(as('Paddy', 'aaaaaaaaaaaaaaaa', 'wrong!')), { hub: false });
});

test('scores survive a restart, and a damaged file is kept aside', async () => {
  assert.deepEqual(createScores(data).list('aaaaaaaaaaaaaaaa'), (await board(PADDY)).boards);
  const dir = path.join(data, 'broken'); fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'scores.json'), '{oops');
  assert.deepEqual(createScores(dir).list(), []);
  assert.match(fs.readdirSync(dir)[0], /^scores\.json\.bad-/);
});

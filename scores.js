// Where on Earth: the leaderboard. Kept in data/scores.json, by the player's game hub id.
// There is one board per exact settings (region, time, movement, rounds), so scores compare like with like.
import fs from 'node:fs';
import path from 'node:path';

const keyOf = s => [s.region, s.time, s.move ? 1 : 0, s.rounds].join('|');
const byBest = (a, b) => b.best - a.best || a.bestAt - b.bestAt; // on a tie, whoever got there first

export function createScores(dir) {
  const file = path.join(dir, 'scores.json');
  let boards = {};
  try { boards = JSON.parse(fs.readFileSync(file, 'utf8')).boards || {}; } catch (e) {
    // Keep a damaged file for a look later instead of writing over it.
    if (e.code !== 'ENOENT') { console.warn(`Could not read ${file} (${e.message}); starting an empty leaderboard.`); try { fs.renameSync(file, `${file}.bad-${Date.now()}`); } catch { /* unreadable */ } }
  }
  function save() {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file + '.tmp', JSON.stringify({ boards }));
      fs.renameSync(file + '.tmp', file);
    } catch (e) { console.warn('Could not save the leaderboard:', e.message); }
  }
  return {
    /** Record a finished game. seats: [{ id, name, total }]. Returns id -> { rank, best } (best: a new personal best). */
    record(settings, seats) {
      const seen = new Map();
      for (const s of seats) if (!seen.has(s.id) || seen.get(s.id).total < s.total) seen.set(s.id, s); // one person in two tabs counts once
      if (!seen.size) return {};
      const board = boards[keyOf(settings)] ||= {}, multi = seen.size > 1, top = Math.max(...[...seen.values()].map(s => s.total)), out = {};
      for (const s of seen.values()) {
        const p = board[s.id] ||= { best: -1, bestAt: 0, sum: 0, games: 0, multi: 0, wins: 0 };
        out[s.id] = { best: s.total > p.best };
        if (s.total > p.best) { p.best = s.total; p.bestAt = Date.now(); }
        p.name = s.name; p.sum += s.total; p.games++;
        if (multi) { p.multi++; if (s.total === top && top > 0) p.wins++; }
      }
      const order = Object.entries(board).sort((a, b) => byBest(a[1], b[1])).map(([id]) => id);
      for (const id of seen.keys()) out[id].rank = order.indexOf(id) + 1;
      save();
      return out;
    },
    /** Every board that has been played, most played first. */
    list(me) {
      return Object.entries(boards).map(([key, board]) => {
        const [region, time, move, rounds] = key.split('|');
        const players = Object.entries(board).sort((a, b) => byBest(a[1], b[1])).slice(0, 50)
          .map(([id, p], i) => ({ rank: i + 1, me: id === me, name: p.name, best: p.best, avg: Math.round(p.sum / p.games), games: p.games, multi: p.multi, wins: p.wins }));
        return { region, time: +time, move: move === '1', rounds: +rounds, games: Object.values(board).reduce((n, p) => n + p.games, 0), players };
      }).sort((a, b) => b.games - a.games);
    }
  };
}

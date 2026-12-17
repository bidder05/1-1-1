// 111 Classic - game server. Start with: npm start
// Same network messages as Basic. Rules: coins 1 to 10, reusable, limited only by the purse (111 to start).
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const BID_MS = process.env.BID_MS !== undefined ? +process.env.BID_MS : 10000;
const PAUSE_MS = process.env.PAUSE_MS !== undefined ? +process.env.PAUSE_MS : 10000;
const ROUNDS = 21, MAX_SKIPS = 4;      // 5th skip ends the game
const START_PURSE = 111, MIN_COIN = 1, MAX_COIN = 10;
const WIN_TOKENS = 11;                 // the first player to win 11 tokens wins at once
const rooms = new Map();

const T = { html: 'text/html; charset=utf-8', png: 'image/png', json: 'application/json' };
const FILES = {
  '/': ['index.html', T.html], '/index.html': ['index.html', T.html], '/privacy': ['privacy.html', T.html],
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'], '/sw.js': ['sw.js', 'text/javascript'],
  '/icon-192.png': ['icon-192.png', T.png], '/icon-512.png': ['icon-512.png', T.png], '/icon-maskable-512.png': ['icon-maskable-512.png', T.png],
  '/.well-known/assetlinks.json': ['assetlinks.json', T.json]
};
const server = http.createServer((req, res) => {
  const f = FILES[req.url.split('?')[0]];
  let body = null;
  if (f) { try { body = fs.readFileSync(path.join(__dirname, f[0])); } catch (e) {} }
  if (!body) { res.writeHead(404); return res.end('Not found'); }
  res.writeHead(200, { 'Content-Type': f[1], 'Cache-Control': 'no-cache' });
  res.end(body);
});
const wss = new WebSocketServer({ server, maxPayload: 1024 });

const send = (ws, o) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); };
const newCode = () => {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; let c;
  do { c = ''; for (let i = 0; i < 4; i++) c += abc[crypto.randomInt(abc.length)]; } while (rooms.has(c));
  return c;
};
const newPlayer = ws => ({ token: crypto.randomUUID(), ws, purse: START_PURSE, shownPurse: START_PURSE, tokens: 0, reached: [], skips: 0, shown: 0 });
// shownPurse: the purse as it stood when the last round ended (what the opponent's battery is based on).
// reached[k]: the round in which this player won their (k+1)th token (used when tokens are equal at the end).

// What one player is allowed to see. The opponent's purse, coin and bid are never included.
function view(room, me) {
  const v = { t: 'state', code: room.code, phase: room.phase, round: room.round, rounds: ROUNDS };
  if (room.phase === 'waiting') return v;
  const i = room.players.indexOf(me), o = room.players[1 - i], bidding = room.phase === 'bidding';
  Object.assign(v, {
    you: i === 0 ? 'A' : 'B',
    purse: me.purse,
    maxCoin: Math.min(MAX_COIN, me.purse),   // biggest coin this player can still use
    tokens: { you: me.tokens, opp: o.tokens },
    // Opponent's purse is shown only as a battery (rounded to 10% and a colour level, never the exact amount),
    // and it only changes when a round ends, so it can't give away a bid that is still hidden.
    battery: { pct: Math.round(o.shownPurse / START_PURSE * 10) * 10, level: o.shownPurse >= 70 ? 'g' : o.shownPurse >= 30 ? 'y' : 'r' },
    skips: { you: me.shown, opp: o.shown }, maxSkips: MAX_SKIPS,
    first: room.first === i ? 'you' : 'opp',
    turn: bidding ? (room.turn === i ? 'you' : 'opp') : null,
    left: bidding || room.phase === 'between' ? Math.max(0, room.deadline - Date.now()) : 0,
    total: bidding ? BID_MS : PAUSE_MS
  });
  if (room.last) v.last = { round: room.last.round, winner: room.last.winner === i ? 'you' : 'opp', bid: room.last.bid, tie: room.last.tie };
  if (room.phase === 'over') {
    const r = room.over;
    v.over = { result: r.draw ? 'draw' : r.winner === i ? 'win' : 'lose', elim: r.elim === undefined ? null : r.elim === i ? 'you' : 'opp', tiebreak: !!r.tiebreak };
  }
  return v;
}
const broadcast = room => room.players.forEach(p => send(p.ws, view(room, p)));

function start(room) {
  if (Math.random() < 0.5) room.players.reverse(); // random who is A and who is B
  room.first = 0; room.round = 0; room.phase = 'between'; room.deadline = Date.now() + PAUSE_MS;
  broadcast(room);
  room.timer = setTimeout(() => startRound(room), PAUSE_MS);
}
function startRound(room) {
  if (room.phase === 'over') return;
  room.round++; room.phase = 'bidding'; room.bids = [null, null]; room.turn = room.first;
  startTurn(room); broadcast(room);
}
function startTurn(room) {
  clearTimeout(room.timer);
  room.deadline = Date.now() + BID_MS;
  const who = room.turn;
  room.timer = setTimeout(() => timeout(room, who), BID_MS);
}
function timeout(room, who) {
  if (room.phase !== 'bidding' || room.turn !== who) return;
  const p = room.players[who];
  if (++p.skips > MAX_SKIPS) return endGame(room, who); // 5th skip: round not scored
  place(room, who, MIN_COIN);                           // auto-bid the smallest coin (1)
}
function place(room, who, coin) {
  clearTimeout(room.timer);
  const p = room.players[who];
  p.purse -= coin;
  room.bids[who] = coin;
  if (who === room.first) { room.turn = 1 - who; startTurn(room); broadcast(room); }
  else resolve(room);
}
function resolve(room) {
  const f = room.first, s = 1 - f, tie = room.bids[f] === room.bids[s];
  const w = room.bids[f] >= room.bids[s] ? f : s; // a tie goes to the first bidder
  room.players[w].tokens++; room.players[w].reached.push(room.round);
  room.players.forEach(p => { p.shown = p.skips; p.shownPurse = p.purse; }); // skip counters and the opponent's battery change only when a round is complete
  room.last = { round: room.round, winner: w, bid: room.bids[w], tie };
  room.first = tie ? f : s;
  room.bids = [null, null];
  if (room.players[w].tokens >= WIN_TOKENS) return endGame(room, null); // 11 tokens end the game immediately

  // Purse run-out: as soon as a purse is empty the game ends.
  // If the other player still has money, they take the remaining tokens, paying 1 from their purse for each one.
  // If both purses are empty, the tokens are compared as they stand (equal tokens: the player who reached that number first wins).
  const [a, b] = room.players;
  if (a.purse <= 0 || b.purse <= 0) {
    if ((a.purse > 0) !== (b.purse > 0)) {
      const rich = a.purse > 0 ? a : b;
      const take = Math.min(ROUNDS - room.round, rich.purse);
      for (let k = 1; k <= take; k++) rich.reached.push(room.round + k); // these tokens come after every round played
      rich.tokens += take; rich.purse -= take;
    }
    return endGame(room, null);
  }
  if (room.round >= ROUNDS) return endGame(room, null);

  room.phase = 'between'; room.turn = null; room.deadline = Date.now() + PAUSE_MS; broadcast(room);
  room.timer = setTimeout(() => startRound(room), PAUSE_MS);
}
function endGame(room, elim) {
  clearTimeout(room.timer); room.phase = 'over'; room.turn = null;
  room.players.forEach(p => { p.shown = p.skips; p.shownPurse = p.purse; });
  const [a, b] = room.players;
  if (elim !== null) {
    const out = room.players[elim], opp = room.players[1 - elim];
    if (out.tokens >= WIN_TOKENS) room.over = { winner: elim, elim };       // safety net: can't happen now, the game already ended at 11 tokens
    else if (opp.tokens === 0) room.over = { draw: true, elim };            // opponent has no tokens: draw
    else room.over = { winner: 1 - elim, elim };
  } else {
    if (a.tokens !== b.tokens) room.over = { winner: a.tokens > b.tokens ? 0 : 1 };
    else {                                   // equal tokens (both purses are empty): the player who reached that number first wins
      const n = a.tokens, ra = a.reached[n - 1], rb = b.reached[n - 1];
      room.over = n > 0 && ra !== rb ? { winner: ra < rb ? 0 : 1, tiebreak: true } : { draw: true };
    }
  }
  broadcast(room);
}

function join(ws, m) {
  const room = rooms.get(String(m.code || '').toUpperCase().trim());
  if (!room) return send(ws, { t: 'err', m: 'Game not found. Check the code.', reset: true });
  room.touched = Date.now();
  let me = room.players.find(p => p.token === m.token);
  if (me) { // reconnecting: put the player back exactly where they were
    if (me.ws && me.ws !== ws) { send(me.ws, { t: 'err', m: 'This game was opened in another window.', fatal: true }); me.ws.close(); }
    me.ws = ws;
  } else if (room.players.length < 2) { me = newPlayer(ws); room.players.push(me); }
  else return send(ws, { t: 'err', m: 'That game already has two players.', reset: true });
  ws.room = room; ws.me = me;
  send(ws, { t: 'joined', code: room.code, token: me.token });
  if (room.players.length === 2 && room.phase === 'waiting') start(room); else send(ws, view(room, me));
}
function create(ws) {
  const room = { code: newCode(), players: [], phase: 'waiting', round: 0, touched: Date.now() };
  rooms.set(room.code, room);
  join(ws, { code: room.code });
}
function bid(ws, m) {
  const room = ws.room, me = ws.me;
  if (!room || room.phase !== 'bidding') return;
  const who = room.players.indexOf(me);
  if (room.turn !== who) return send(ws, view(room, me));
  const coin = Number(m.coin);
  if (!Number.isInteger(coin) || coin < MIN_COIN || coin > MAX_COIN) return send(ws, { t: 'err', m: 'Pick a coin from 1 to 10.' });
  if (coin > me.purse) return send(ws, { t: 'err', m: `Your purse has ${me.purse} left, so you can't use the ${coin} coin.` });
  place(room, who, coin);
}

wss.on('connection', ws => {
  ws.alive = true;
  ws.on('pong', () => { ws.alive = true; });
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch (e) { return; }
    if (!m || typeof m !== 'object') return;
    if (ws.room) ws.room.touched = Date.now();
    if (m.t === 'create' && !ws.room) create(ws);
    else if (m.t === 'join' && !ws.room) join(ws, m);
    else if (m.t === 'bid') bid(ws, m);
  });
  ws.on('close', () => { if (ws.me && ws.me.ws === ws) ws.me.ws = null; });
});

setInterval(() => {
  wss.clients.forEach(ws => { if (!ws.alive) return ws.terminate(); ws.alive = false; ws.ping(); });
  rooms.forEach((r, code) => { if (Date.now() - r.touched > 30 * 60 * 1000) { clearTimeout(r.timer); rooms.delete(code); } });
}, 20000);

server.listen(PORT, () => console.log('111 Classic running at http://localhost:' + PORT));

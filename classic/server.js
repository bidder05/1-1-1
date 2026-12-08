// Bidder version 2 - game server
// Start with:  npm start   then open http://localhost:3000
// The server is the referee: it enforces every rule, the timers and keeps bids secret.

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

// ---------- Game settings (change numbers here to tune the game) ----------
const PORT = process.env.PORT || 3000;
const ROUNDS = 21;                       // rounds played = tokens up for bid
const BID_SECONDS = process.env.BID_SECONDS !== undefined ? Number(process.env.BID_SECONDS) : 10;     // time per bid
const PAUSE_SECONDS = process.env.PAUSE_SECONDS !== undefined ? Number(process.env.PAUSE_SECONDS) : 10; // pause between rounds
const MAX_SKIPS = 5;                     // the 5th skip eliminates the player
const WIN_TOKENS = 11;                   // 11+ tokens: eliminated player still wins
const START_PURSE = 111;
// Version 2 rule: coins 1 to 10, no limit on how often each can be used.
// The only limit is the purse: a coin can't be bigger than the purse left.
const MAX_COIN = 10;
const MIN_COIN = 1;
const PUBLIC_DIR = path.join(__dirname, 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
};

const rooms = new Map(); // room code -> room

// ---------- Web server: sends the game page files to the browser ----------
const server = http.createServer((req, res) => {
  const urlPath = req.url.split('?')[0];
  const file = urlPath === '/' ? 'index.html' : urlPath.slice(1);
  const fullPath = path.normalize(path.join(PUBLIC_DIR, file));
  if (!fullPath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  fs.readFile(fullPath, (err, data) => {
    if (err) {
      res.writeHead(404);
      return res.end('Not found');
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(fullPath)] || 'application/octet-stream' });
    res.end(data);
  });
});

// ---------- WebSocket server: the live link between the two browsers ----------
const wss = new WebSocketServer({ server });
wss.on('connection', (ws) => {
  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch (e) {
      return;
    }
    handleMessage(ws, msg);
  });
  ws.on('close', () => handleClose(ws));
});

// ---------- Small helpers ----------
const other = (i) => (i === 0 ? 1 : 0);
const uid = () => crypto.randomBytes(12).toString('hex');
function makeCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no look-alike letters
  let code = '';
  for (let i = 0; i < 4; i++) code += chars[crypto.randomInt(chars.length)];
  return code;
}
function send(ws, msg) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
}
function availableTokens(room) {
  const won = new Set([...room.players[0].tokens, ...room.players[1].tokens]);
  const list = [];
  for (let n = 1; n <= ROUNDS; n++) if (!won.has(n)) list.push(n);
  return list;
}

// ---------- Messages from the browsers ----------
function handleMessage(ws, msg) {
  switch (msg.type) {
    case 'create':
      return createGame(ws);
    case 'join':
      return joinGame(ws, String(msg.code || '').toUpperCase().trim());
    case 'rejoin':
      return rejoinGame(ws, String(msg.code || '').toUpperCase(), String(msg.playerId || ''));
    case 'bid':
      return playerBids(ws, Number(msg.coin));
  }
}

function createGame(ws) {
  let code;
  do {
    code = makeCode();
  } while (rooms.has(code));
  const room = { code, players: [], game: null };
  rooms.set(code, room);
  addPlayer(room, ws);
  broadcast(room); // shows the waiting screen with the room code
}

function addPlayer(room, ws) {
  const p = {
    id: uid(),
    ws,
    purse: START_PURSE, // money left to spend (never sent to the opponent)
    tokens: [],         // token numbers won
    skips: 0,           // real skip count (server uses this)
    shownSkips: 0,      // skip count shown on screen (updates after each round)
    bid: null,          // coin placed this round (never sent to the opponent)
  };
  room.players.push(p);
  ws.roomCode = room.code;
  ws.playerId = p.id;
  send(ws, { type: 'joined', code: room.code, playerId: p.id });
  return p;
}

function joinGame(ws, code) {
  const room = rooms.get(code);
  if (!room) return send(ws, { type: 'error', message: 'Room not found. Check the code.' });
  if (room.players.length >= 2) return send(ws, { type: 'error', message: 'This game is already full.' });
  addPlayer(room, ws);
  if (room.players.length === 2) {
    // Randomly decide who is A and who is B
    if (Math.random() < 0.5) room.players.reverse();
    startGame(room);
  } else {
    broadcast(room);
  }
}

function rejoinGame(ws, code, playerId) {
  const room = rooms.get(code);
  const p = room && room.players.find((x) => x.id === playerId);
  if (!p) {
    return send(ws, { type: 'error', fatal: true, message: 'Could not restore your game. Start a new one.' });
  }
  p.ws = ws;
  ws.roomCode = code;
  ws.playerId = playerId;
  send(ws, { type: 'joined', code, playerId });
  broadcast(room);
}

function handleClose(ws) {
  const room = rooms.get(ws.roomCode);
  if (!room) return;
  const p = room.players.find((x) => x.id === ws.playerId);
  if (p && p.ws === ws) p.ws = null; // timers keep running; skip rules still apply
  broadcast(room);
}

// ---------- Game flow ----------
function startGame(room) {
  room.game = {
    round: 1,
    firstIndex: 0,   // whose turn it is to bid first this round (0 = player A)
    bidIndex: 0,     // whose bid is expected right now
    phase: 'bidding', // 'bidding' | 'pause' | 'ended'
    deadline: 0,
    timer: null,
    pauseTimer: null,
    result: null,    // last round's reveal (winning coin only)
    outcome: null,   // final result
  };
  beginRound(room);
}

function beginRound(room) {
  const g = room.game;
  g.phase = 'bidding';
  g.result = null;
  room.players.forEach((p) => (p.bid = null));
  g.bidIndex = g.firstIndex;
  startTimer(room);
  broadcast(room);
}

function startTimer(room) {
  const g = room.game;
  clearTimeout(g.timer);
  g.deadline = Date.now() + BID_SECONDS * 1000;
  g.timer = setTimeout(() => onTimeout(room), BID_SECONDS * 1000);
}

// Time ran out: auto-bid the smallest coin and count one skip.
function onTimeout(room) {
  const g = room.game;
  if (!g || g.phase !== 'bidding') return;
  const idx = g.bidIndex;
  const p = room.players[idx];
  p.skips += 1;
  if (p.skips >= MAX_SKIPS) return endBySkip(room, idx);
  placeBid(room, idx, MIN_COIN); // smallest coin is 1 in version 2
}

function playerBids(ws, coin) {
  const room = rooms.get(ws.roomCode);
  if (!room || !room.game) return;
  const g = room.game;
  const idx = room.players.findIndex((p) => p.id === ws.playerId);
  if (g.phase !== 'bidding') return send(ws, { type: 'error', message: 'Not bidding right now.' });
  if (idx !== g.bidIndex) return send(ws, { type: 'error', message: "It's not your turn to bid." });
  const p = room.players[idx];
  if (!Number.isInteger(coin) || coin < MIN_COIN || coin > MAX_COIN) {
    return send(ws, { type: 'error', message: 'Pick a coin from 1 to 10.' });
  }
  if (coin > p.purse) {
    return send(ws, { type: 'error', message: `Your purse has ${p.purse} left, so you can't use the ${coin} coin.` });
  }
  placeBid(room, idx, coin);
}

function placeBid(room, idx, coin) {
  const g = room.game;
  const p = room.players[idx];
  clearTimeout(g.timer);
  p.purse -= coin;
  p.bid = coin;
  if (idx === g.firstIndex) {
    // First bidder has bid: the second bidder gets their own 10 seconds.
    g.bidIndex = other(idx);
    startTimer(room);
    broadcast(room);
  } else {
    resolveRound(room);
  }
}

function resolveRound(room) {
  const g = room.game;
  clearTimeout(g.timer);
  const f = g.firstIndex;
  const s = other(f);
  const bf = room.players[f].bid;
  const bs = room.players[s].bid;
  const tie = bf === bs;
  const winner = tie ? f : bf > bs ? f : s;
  room.players[winner].tokens.push(g.round);
  g.result = { round: g.round, winnerIndex: winner, coin: Math.max(bf, bs), tie };
  room.players.forEach((p) => (p.shownSkips = p.skips));

  // Tie: the first bidder goes first again. Otherwise the first bidder alternates.
  const nextFirst = tie ? f : s;

  if (purseRunOut(room)) return endGame(room, 'purse');
  if (g.round >= ROUNDS) return endGame(room, 'rounds');

  g.round += 1;
  g.firstIndex = nextFirst;
  g.phase = 'pause';
  broadcast(room);
  g.pauseTimer = setTimeout(() => beginRound(room), PAUSE_SECONDS * 1000);
}

// If one purse is empty and the other still has money, the player with money
// takes the remaining tokens, paying 1 from their purse for each one.
function purseRunOut(room) {
  const [a, b] = room.players;
  if ((a.purse > 0) === (b.purse > 0)) return false;
  const rich = a.purse > 0 ? a : b;
  const left = availableTokens(room);
  while (left.length && rich.purse > 0) {
    rich.tokens.push(left.shift());
    rich.purse -= 1;
  }
  return true;
}

// The 5th skip ends the game at once. Tokens are counted as they stood before the current round.
function endBySkip(room, idx) {
  const g = room.game;
  clearTimeout(g.timer);
  const out = room.players[idx];
  const opp = room.players[other(idx)];
  let winner;
  if (out.tokens.length >= WIN_TOKENS) winner = idx;        // 11+ tokens: eliminated player wins
  else if (opp.tokens.length === 0) winner = 'draw';       // opponent has no tokens: draw
  else winner = other(idx);
  room.players.forEach((p) => (p.shownSkips = p.skips));
  g.phase = 'ended';
  g.outcome = { winner, reason: 'skips' };
  broadcast(room);
}

function endGame(room, reason) {
  const g = room.game;
  clearTimeout(g.timer);
  clearTimeout(g.pauseTimer);
  room.players.forEach((p) => (p.shownSkips = p.skips));
  const [a, b] = room.players;
  let winner;
  if (a.tokens.length === b.tokens.length) winner = 'draw';
  else winner = a.tokens.length > b.tokens.length ? 0 : 1;
  g.phase = 'ended';
  g.outcome = { winner, reason };
  broadcast(room);
}

// ---------- What each player is allowed to see ----------
function broadcast(room) {
  room.players.forEach((p, i) => send(p.ws, { type: 'state', state: viewFor(room, i) }));
}

function viewFor(room, i) {
  const g = room.game;
  if (!g) return { status: 'waiting', code: room.code };

  const me = room.players[i];
  const opp = room.players[other(i)];
  const bidding = g.phase === 'bidding';
  const turn = bidding ? (g.bidIndex === i ? 'you' : 'party') : null;

  const upcoming = [];
  for (let n = g.round + 1; n <= ROUNDS; n++) upcoming.push(n);

  let outcome = null;
  if (g.outcome) {
    const w = g.outcome.winner;
    outcome = {
      result: w === 'draw' ? 'draw' : w === i ? 'you' : 'party',
      reason: g.outcome.reason,
    };
  }

  return {
    status: g.phase === 'ended' ? 'ended' : 'playing',
    code: room.code,
    round: g.round,
    phase: g.phase,
    turn,
    deadlineMs: bidding ? Math.max(0, g.deadline - Date.now()) : null,
    purse: me.purse,
    maxCoin: Math.min(MAX_COIN, me.purse), // biggest coin this player can still use
    upcoming,
    you: { tokens: me.tokens, skips: me.shownSkips, bid: me.bid },
    // Party: never the coin, never the purse or hand. Only whether a bid is in.
    party: {
      tokens: opp.tokens,
      skips: opp.shownSkips,
      hasBid: opp.bid !== null,
      connected: !!opp.ws,
    },
    result: g.result
      ? { round: g.result.round, coin: g.result.coin, tie: g.result.tie, youWon: g.result.winnerIndex === i }
      : null,
    outcome,
  };
}

server.listen(PORT, () => {
  console.log(`Bidder v2 is running at http://localhost:${PORT}`);
});

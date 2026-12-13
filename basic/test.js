// Rule tests with computer players. Run with: npm test
const { spawn } = require('child_process');
const WebSocket = require('ws');
const PORT = 3999, URL = 'ws://localhost:' + PORT;
const srv = spawn(process.execPath, ['server.js'], { env: { ...process.env, PORT, BID_MS: 300, PAUSE_MS: 40 }, stdio: 'ignore' });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const ALLOWED = 't code phase round rounds you coins tokens skips maxSkips first turn left total last over'.split(' ');
let fails = 0;
const ok = (c, m) => { console.log((c ? 'PASS  ' : 'FAIL  ') + m); if (!c) fails++; };

class Bot {
  constructor(play, hold) { this.play = play; this.hold = hold; this.states = []; this.leak = false; }
  open(first) {
    return new Promise(res => {
      this.ws = new WebSocket(URL);
      this.ws.on('error', () => res(false));
      this.ws.on('open', () => { this.ws.send(JSON.stringify(first)); res(true); });
      this.ws.on('message', raw => this.got(JSON.parse(raw), String(raw)));
    });
  }
  got(m, raw) {
    if (m.t === 'joined') { this.token = m.token; this.code = m.code; }
    else if (m.t === 'err') this.err = m.m;
    else if (m.t === 'state') {
      if (Object.keys(m).some(k => !ALLOWED.includes(k)) || (this.peer && this.peer.token && raw.includes(this.peer.token))) this.leak = true;
      this.st = m; this.states.push(m);
      if (m.phase === 'bidding' && m.turn === 'you' && this.play && !this.hold) this.play(this, m);
    }
  }
  bid(c) { this.ws.send(JSON.stringify({ t: 'bid', coin: c })); }
  async until(f, ms = 20000) { const t = Date.now(); while (Date.now() - t < ms) { if (this.st && f(this.st)) return true; await sleep(20); } return false; }
}

async function pair(play, hold, playY) {
  const X = new Bot(play, hold), Y = new Bot(playY || play, hold); X.peer = Y; Y.peer = X;
  await X.open({ t: 'create' }); await X.until(s => s.phase === 'waiting');
  await Y.open({ t: 'join', code: X.code });
  await Promise.all([X.until(s => s.phase !== 'waiting'), Y.until(s => s.phase !== 'waiting')]);
  return [X, Y];
}
const biggest = (b, m) => b.bid(m.coins[m.coins.length - 1]);

async function testErrors() {
  const [X, Y] = await pair(null, true);
  const Z = new Bot(null), W = new Bot(null);
  await Z.open({ t: 'join', code: X.code }); await sleep(100);
  await W.open({ t: 'join', code: 'ZZZZ' }); await sleep(100);
  ok(/two players/.test(Z.err || ''), 'a third player cannot join a full game');
  ok(/not found/.test(W.err || ''), 'a wrong room code is refused');
  [X, Y, Z, W].forEach(b => b.ws.close());
}

async function testFullGame() {
  const rec = {};
  const play = (bot, m) => {
    const r = rec[m.round] = rec[m.round] || { bids: {} }, other = m.you === 'A' ? 'B' : 'A';
    r.first = m.first === 'you' ? m.you : other;
    const copy = m.first === 'opp' && r.bids[other] !== undefined && m.coins.includes(r.bids[other]) && Math.random() < 0.5;
    const c = copy ? r.bids[other] : m.coins[Math.floor(Math.random() * m.coins.length)];
    r.bids[m.you] = c; bot.bid(c);
  };
  const [X, Y] = await pair(play, false);
  await Promise.all([X.until(s => s.phase === 'over', 60000), Y.until(s => s.phase === 'over', 60000)]);
  const A = X.st.you === 'A' ? X : Y, B = A === X ? Y : X;
  let tokA = 0, tokB = 0, next = 'A', good = true, ties = 0, played = 0;
  for (let r = 1; r <= 21; r++) {
    const R = rec[r];
    if (!R || R.first !== next) { good = false; break; }
    const sec = next === 'A' ? 'B' : 'A', tie = R.bids[next] === R.bids[sec], w = R.bids[next] >= R.bids[sec] ? next : sec;
    w === 'A' ? tokA++ : tokB++;
    const seen = (A.states.find(s => s.last && s.last.round === r) || {}).last || {};
    if (seen.bid !== R.bids[w] || seen.tie !== tie || (seen.winner === 'you') !== (w === 'A')) good = false;
    if (tie) ties++;
    next = tie ? next : sec;
    played = r;
    if (tokA === 11 || tokB === 11) break; // the game must end here
  }
  ok(good && (tokA === 11 || tokB === 11), 'every round played: right winner, winning coin, tie flag and first bidder (' + played + ' rounds, ' + ties + ' ties)');
  ok(!rec[played + 1], 'no round is played after a player reaches 11 tokens');
  ok(A.st.tokens.you === tokA && B.st.tokens.you === tokB, 'final tokens match (' + tokA + ' - ' + tokB + ')');
  ok(A.st.over && A.st.over.result === (tokA > tokB ? 'win' : 'lose'), 'the player with 11 tokens wins');
  ok(!X.leak && !Y.leak, 'no opponent coins, bids or tokens are ever sent to a player');
  ok(A.st.coins.length === 21 - played, 'one coin was used for each round played');
  X.ws.close(); Y.ws.close();
}

async function testElevenTokens() {
  const asc = [1, 1, 1]; for (let v = 2; v <= 10; v++) asc.push(v, v);        // the order the low bidder plays its coins
  const win = (b, m) => b.bid(Math.min(...m.coins.filter(c => c > asc[m.round - 1]))); // always one step above it: wins every round
  const low = (b, m) => b.bid(m.coins[0]);
  const [X, Y] = await pair(win, false, low);
  await Promise.all([X.until(s => s.phase === 'over', 30000), Y.until(s => s.phase === 'over', 30000)]);
  ok(X.st.tokens.you === 11 && X.st.tokens.opp === 0 && X.st.round === 11, 'the game ends at once when a player wins the 11th token (round 11, not 21)');
  ok(X.st.over && X.st.over.result === 'win' && Y.st.over && Y.st.over.result === 'lose', 'the player with 11 tokens wins and the other loses');
  const n = X.states.length; await sleep(400);
  ok(X.states.length === n && X.st.phase === 'over', 'nothing happens after that: no new round starts');
  X.ws.close(); Y.ws.close();
}

async function testSkips() {
  const [X, Y] = await pair(biggest, true);
  await X.until(s => s.phase === 'bidding'); await Y.until(s => s.phase === 'bidding');
  const idle = X.st.first === 'you' ? X : Y, act = idle === X ? Y : X;
  act.hold = false;
  await act.until(s => s.phase === 'between' && s.last && s.last.round === 1);
  const mid = act.states.find(s => s.round === 1 && s.turn === 'you');
  ok(mid && mid.skips.opp === 0, 'a mid-round skip is not shown until the round is complete');
  ok(act.st.skips.opp === 1 && idle.st.skips.you === 1, 'the skip appears once the round is over');
  ok(idle.st.coins.length === 20 && idle.st.coins.filter(c => c === 1).length === 2, 'the timeout bid the smallest coin');
  X.ws.close(); Y.ws.close();
}

async function testElimination() {
  const [X, Y] = await pair(biggest, true);
  await X.until(s => s.phase === 'bidding'); await Y.until(s => s.phase === 'bidding');
  const idle = X.st.first === 'you' ? X : Y, act = idle === X ? Y : X;
  act.hold = false;
  await act.until(s => s.phase === 'over', 20000);
  ok(act.st.over && act.st.over.result === 'win' && act.st.over.elim === 'opp', 'the 5th skip eliminates the idle player and the other wins');
  ok(idle.st.over && idle.st.over.result === 'lose' && idle.st.over.elim === 'you', 'the eliminated player sees the loss');
  ok(act.st.tokens.you + act.st.tokens.opp === 4, 'the round of the 5th skip is not scored');
  X.ws.close(); Y.ws.close();
}

async function testReconnect() {
  const [X, Y] = await pair(null, true);
  await Y.until(s => s.phase === 'bidding');
  const before = Y.st;
  Y.ws.close(); await sleep(30);
  const Y2 = new Bot(null, true);
  await Y2.open({ t: 'join', code: Y.code, token: Y.token });
  await Y2.until(s => s.you);
  ok(Y2.st.you === before.you && Y2.st.round === before.round && JSON.stringify(Y2.st.coins) === JSON.stringify(before.coins), 'a reconnecting player gets the same game back');
  X.ws.close(); Y2.ws.close();
}

async function waitUp() {
  for (let i = 0; i < 50; i++) {
    const up = await new Promise(r => { const w = new WebSocket(URL); w.on('open', () => { w.close(); r(true); }); w.on('error', () => r(false)); });
    if (up) return;
    await sleep(100);
  }
  throw new Error('server did not start');
}

(async () => {
  try {
    await waitUp();
    await testErrors(); await testFullGame(); await testElevenTokens(); await testSkips(); await testElimination(); await testReconnect();
  } catch (e) { console.log('FAIL  test crashed: ' + e.message); fails++; }
  console.log(fails ? fails + ' check(s) FAILED' : 'All checks passed');
  srv.kill(); process.exit(fails ? 1 : 0);
})();

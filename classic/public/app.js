// Bidder version 2 - what happens in each player's browser.
// The browser only draws what the server tells it. The server is the referee.

const $ = (id) => document.getElementById(id);
const SESSION_KEY = 'bidder-v2-session';
const TOTAL_ROUNDS = 21;

let ws = null;
let state = null;        // latest view sent by the server
let selectedCoin = null; // coin tapped by the player, waiting for "Place bid"
let deadlineAt = 0;      // when your timer ends (in this browser's clock)
let lastResultKey = '';  // so the token flips only once per round result

// ---------- Connection ----------
function connect() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}`);
  ws.onopen = () => {
    hideBanner();
    const s = getSession();
    if (s) send({ type: 'rejoin', code: s.code, playerId: s.playerId });
  };
  ws.onmessage = (e) => handleServer(JSON.parse(e.data));
  ws.onclose = () => {
    showBanner('Connection lost. Reconnecting...');
    setTimeout(connect, 2000);
  };
}

function send(obj) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
}

function handleServer(msg) {
  if (msg.type === 'joined') saveSession(msg.code, msg.playerId);
  if (msg.type === 'state') {
    state = msg.state;
    render();
  }
  if (msg.type === 'error') {
    if (msg.fatal) {
      clearSession();
      state = null;
      showScreen('lobby');
    }
    toast(msg.message);
  }
}

// ---------- Saved session (lets a refresh or reconnect return to the same game) ----------
function saveSession(code, playerId) {
  localStorage.setItem(SESSION_KEY, JSON.stringify({ code, playerId }));
}
function getSession() {
  try {
    return JSON.parse(localStorage.getItem(SESSION_KEY));
  } catch (e) {
    return null;
  }
}
function clearSession() {
  localStorage.removeItem(SESSION_KEY);
}

// ---------- Screens ----------
function showScreen(name) {
  ['lobby', 'waiting', 'game'].forEach((n) => {
    $('screen-' + n).classList.toggle('hidden', n !== name);
  });
}

function render() {
  if (!state) return;
  if (state.status === 'waiting') {
    showScreen('waiting');
    $('wait-code').textContent = state.code;
    $('wait-link').textContent = `${location.origin}/?room=${state.code}`;
  } else {
    showScreen('game');
    renderGame();
  }
  const ended = state.status === 'ended';
  $('screen-end').classList.toggle('hidden', !ended);
  if (ended) renderEnd();
}

function renderGame() {
  const s = state;
  deadlineAt = s.deadlineMs != null ? Date.now() + s.deadlineMs : 0;
  const myTurn = s.phase === 'bidding' && s.turn === 'you';
  const partyTurn = s.phase === 'bidding' && s.turn === 'party';

  $('round-label').textContent = `Round ${s.round} of ${TOTAL_ROUNDS}`;
  $('purse-label').textContent = `Purse ${s.purse}`;

  let turnText = '';
  if (myTurn) turnText = 'Your turn to bid';
  else if (partyTurn) turnText = "Party's turn to bid";
  else if (s.phase === 'pause') turnText = 'Next round starting...';
  $('turn-label').textContent = turnText;

  // Party's Lobby: never shows their coin number, only "#" once a bid is in
  $('party-title').textContent = s.party.connected ? "Party's Lobby" : "Party's Lobby (offline)";
  $('party-coin').textContent = s.party.hasBid ? '#' : partyTurn ? 'Waiting.....' : '';
  $('party-coin').classList.toggle('active', partyTurn);
  $('party-tokens').textContent = s.party.tokens.length
    ? `Tokens: ${s.party.tokens.join(', ')}`
    : 'Tokens: none yet';
  $('party-skips').innerHTML = dots(s.party.skips);

  // Your Lobby: your own bid, or your timer while it is your turn
  $('you-coin').classList.toggle('active', myTurn);
  if (!myTurn) $('you-coin').textContent = s.you.bid != null ? s.you.bid : '';
  updateTimer();
  $('you-tokens').textContent = s.you.tokens.length
    ? `Tokens: ${s.you.tokens.join(', ')}`
    : 'Tokens: none yet';
  $('you-skips').innerHTML = dots(s.you.skips);

  // Upcoming tokens shown as small chips
  $('upcoming').innerHTML = s.upcoming.map((n) => `<span class="chip">${n}</span>`).join('');

  // Big token: the next token, or the result of the round just finished
  const tok = $('token');
  if (s.result) {
    const who = s.result.youWon ? 'You' : 'Party';
    tok.textContent = (s.result.tie ? 'Tie. ' : '') + `Won by ${who} with ${s.result.coin}`;
    tok.classList.toggle('win', s.result.youWon);
    tok.classList.toggle('lose', !s.result.youWon);
    const key = String(s.result.round);
    if (key !== lastResultKey) {
      lastResultKey = key;
      tok.classList.remove('flip');
      void tok.offsetWidth; // restart the animation
      tok.classList.add('flip');
    }
  } else {
    tok.textContent = `${ordinal(s.round)} Token on Bid`;
    tok.classList.remove('win', 'lose', 'flip');
  }

  // Your coins: 1 to 10, no count limit. Coins bigger than your purse are greyed out.
  if (selectedCoin !== null && selectedCoin > s.maxCoin) selectedCoin = null;
  const hand = $('hand');
  hand.innerHTML = '';
  for (let v = 1; v <= 10; v++) {
    const b = document.createElement('button');
    b.textContent = v;
    const tooBig = v > s.maxCoin;
    b.className = 'coin-btn ' + (s.maxCoin === 1 ? 'red' : 'green') + (v === selectedCoin ? ' selected' : '');
    b.disabled = !myTurn || tooBig;
    b.onclick = () => {
      selectedCoin = v;
      renderGame();
    };
    hand.appendChild(b);
  }

  const confirm = $('btn-confirm');
  confirm.disabled = !(myTurn && selectedCoin !== null);
  confirm.textContent = selectedCoin !== null ? `Place bid: ${selectedCoin}` : 'Place bid';
}

function renderEnd() {
  const o = state.outcome;
  if (!o) return;
  const title = o.result === 'you' ? 'You win!' : o.result === 'party' ? 'Party wins' : "It's a draw";
  const reasons = {
    rounds: 'All 21 rounds are over.',
    purse: 'A purse ran out.',
    skips: 'A player was eliminated after 5 skips.',
  };
  $('end-title').textContent = title;
  $('end-detail').textContent =
    `${reasons[o.reason] || ''} Tokens: You ${state.you.tokens.length}, Party ${state.party.tokens.length}.`;
}

// ---------- Timer (shows the seconds left inside your coin) ----------
function updateTimer() {
  if (!state || state.phase !== 'bidding' || state.turn !== 'you') return;
  const left = Math.max(0, Math.ceil((deadlineAt - Date.now()) / 1000));
  $('you-coin').textContent = left + 's';
}
setInterval(updateTimer, 250);

// ---------- Small helpers ----------
function dots(n) {
  let html = '';
  for (let i = 0; i < 5; i++) html += `<span class="dot ${i < n ? 'on' : ''}"></span>`;
  return html;
}
function ordinal(n) {
  const suffix = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return n + (suffix[(v - 20) % 10] || suffix[v] || suffix[0]);
}
function toast(text) {
  const t = $('toast');
  t.textContent = text;
  t.classList.remove('hidden');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.add('hidden'), 2500);
}
function showBanner(text) {
  $('banner').textContent = text;
  $('banner').classList.remove('hidden');
}
function hideBanner() {
  $('banner').classList.add('hidden');
}

// ---------- Buttons ----------
$('btn-create').onclick = () => send({ type: 'create' });
$('btn-join').onclick = () => {
  const code = $('input-code').value.trim().toUpperCase();
  if (code.length !== 4) return toast('Enter the 4-character room code.');
  send({ type: 'join', code });
};
$('btn-copy').onclick = () => {
  navigator.clipboard.writeText($('wait-link').textContent);
  toast('Link copied. Send it to your friend.');
};
$('btn-confirm').onclick = () => {
  if (selectedCoin === null) return;
  send({ type: 'bid', coin: selectedCoin });
  selectedCoin = null;
};
$('btn-again').onclick = () => {
  clearSession();
  location.href = '/';
};

// If the link has ?room=CODE, fill the code in for the player
const roomParam = new URLSearchParams(location.search).get('room');
if (roomParam) $('input-code').value = roomParam.toUpperCase();

connect();

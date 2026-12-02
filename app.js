/* Predictions: game state, rendering and input. Needs engine.js loaded first. */
'use strict';

/* ---------- State ---------- */
const other = p => (p === 'R' ? 'B' : 'R');
const HISTORY_LIMIT = 500;
const STEAL = 's';   // in the move log; every other entry is a [square, piece] pair
let starter = 'R', S, history = [], sel = 12;

/* Two ways to play.
   'local': both players share this device and simply take turns.
   'link':  play by correspondence. Each copy of the link belongs to one player (its seat). You can only move
            when it's your seat's turn; then you send the link, and your own copy waits for the reply.
            Undo only takes back the move you haven't sent yet.
   'cloud': play online. Each player has their own link to a shared room (online.js), and a move shows up on the
            other screen as soon as it's made. Undo takes back your last move until your opponent replies. */
let mode = 'local';
let seat = 'R';         // link mode: whose copy of the game this is
let base = 0;           // link mode: length of the move log as it arrived (or was last sent); later moves are yours, unsent
let sent = '';          // link mode: '' or how the position last went out: 'sent' / 'copied' / 'manual'
let pushCode = false;   // the next address change gets its own entry in the browser's history (a new game)
let room = '';          // cloud mode: the room's id
let online;             // cloud mode: what this screen knows about the room and its connection
const resetOnline = () => { online = { ready: false, up: false, joined: {}, peers: {}, gone: false, error: '', invited: '' }; };
resetOnline();
const opp = () => other(seat);
const lastMover = () => (S.phase === 'over' ? S.turn : other(S.turn));
const pending = () => mode === 'link' && S.log.length > base;
const canMove = () => S.phase === 'play' &&
  (mode === 'local' || (S.turn === seat && (mode === 'link' || (online.ready && online.up))));
// The mode is chosen at the start: same-device play locks at the first move, link play once a link has gone out
// or come in, online play at the first move or once the opponent has joined. A new game unlocks it.
const modeLocked = () => (mode === 'local' ? S.log.length > 0
                        : mode === 'link' ? base > 0 || !!sent
                        : S.log.length > 0 || !!online.joined[opp()]);
const canUndo = () => (mode === 'local' ? history.length > 0
                     : mode === 'link' ? pending()
                     : online.ready && online.up && history.length > 0 && S.log.length > 0 && lastMover() === seat);

function fresh() {
  return { board: Array(25).fill(null), first: starter, turn: starter, phase: 'play', moves: 0, last: -1,
           status: LINES.map(() => ({ decided: false })), log: [] };
}
const save = () => { history.push(JSON.stringify(S)); if (history.length > HISTORY_LIMIT) history.shift(); };
const finishIfDone = () => { if (S.status.every(s => s.decided)) S.phase = 'over'; };

function newGame() {
  if (mode === 'cloud') {      // leave the room for a fresh game on this screen; the back button returns to it
    leaveRoom(); mode = 'local'; history = []; pushCode = true;
  } else if (mode === 'local') {
    if (S.moves > 0) save();   // keep the old game reachable with undo
  } else {
    history = [];              // in link mode the old game stays reachable with the browser's back button
    pushCode = true;
  }
  S = fresh(); seat = S.first; base = 0; sent = ''; sel = 12; render();
}
function applyPlay(i, v) {
  if (S.phase !== 'play' || !isLegal(S.board, i, v)) return false;
  save();
  S.board[i] = { v, o: S.turn };
  S.moves++; S.last = i;
  S.log.push([i, v]);
  S.status = S.status.map((s, li) => (s.decided ? s : analyzeLine(S.board, LINES[li].cells)));
  finishIfDone();
  if (S.phase !== 'over') S.turn = other(S.turn);
  return true;
}
const canSteal = () => S.phase === 'play' && S.moves === 1 && S.board[S.last]?.o === S.first;
function applySteal() {
  if (!canSteal()) return false;
  save();
  S.board[S.last] = { ...S.board[S.last], o: S.turn };
  S.turn = S.first;
  S.log.push(STEAL);
  S.status = analyzeAll(S.board);
  finishIfDone();
  return true;
}
function play(i, v) { const prev = roomCode(); if (applyPlay(i, v)) { sel = -1; render(); commit(prev); } }
function steal() { const prev = roomCode(); if (applySteal()) { sel = -1; render(); commit(prev); } }
function undo() {
  if (!canUndo()) return;
  const was = S.last, prev = roomCode();
  S = JSON.parse(history.pop());
  starter = S.first;
  sel = canMove() && was >= 0 && !S.board[was] ? was : -1;   // the square you took back stays picked
  render();
  commit(prev);
}
function scores() {
  const sc = { R: 0, B: 0 };
  for (const s of S.status) if (s.decided && s.winner) sc[s.winner]++;
  return sc;
}

/* ---------- The game in the address ----------
   The hash holds the whole game, packed small; reloading or opening the link replays it.
   Two characters of header: five flags plus 32 × the number of pieces down. Then the moves as one number:
   each move picks one of the empty squares left and one of six pieces, so the choices multiply into a single
   number, written in base 64. A full 25-move game is about 26 characters.
   In link play each copy belongs to one seat, and a copy marked sent is waiting for the reply. So on reload an
   unsent move can still be sent or taken back, and a sent one just waits. */
const ALPHA = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ-_';
const BASE = ALPHA.length, BIG = BigInt(BASE);
const F_LINK = 1, F_BLUE_SEAT = 2, F_SENT = 4, F_BLUE_FIRST = 8, F_STEAL = 16;

function encode(who, link = mode === 'link') {
  const plays = S.log.filter(t => t !== STEAL);
  const flags = (link ? F_LINK : 0) | (link && who === 'B' ? F_BLUE_SEAT : 0) | (link && sent && who === seat ? F_SENT : 0)
              | (S.first === 'B' ? F_BLUE_FIRST : 0) | (S.log.includes(STEAL) ? F_STEAL : 0);
  const header = flags + 32 * plays.length;
  const empty = range(25);
  let n = 0n, scale = 1n;
  for (const [i, v] of plays) {
    const k = empty.indexOf(i);
    n += BigInt(k * 6 + v - 1) * scale;
    scale *= BigInt(empty.length * 6);
    empty.splice(k, 1);
  }
  let tail = '';
  for (; n > 0n; n /= BIG) tail = ALPHA[Number(n % BIG)] + tail;
  return ALPHA[Math.floor(header / BASE)] + ALPHA[header % BASE] + tail;
}
function decode(code) {
  const digits = [...code].map(c => ALPHA.indexOf(c));
  if (digits.length < 2 || digits.includes(-1)) return null;
  const header = digits[0] * BASE + digits[1], flags = header % 32, count = Math.floor(header / 32);
  if (count > 25 || ((flags & F_STEAL) && !count)) return null;   // a steal needs a first move to take
  let n = 0n;
  for (const d of digits.slice(2)) n = n * BIG + BigInt(d);
  const empty = range(25), plays = [];
  for (let k = 0; k < count; k++) {
    const r = BigInt(empty.length * 6), d = Number(n % r);
    n /= r;
    plays.push([empty.splice(Math.floor(d / 6), 1)[0], d % 6 + 1]);
  }
  if (n !== 0n) return null;
  const link = !!(flags & F_LINK);
  return { link, seat: flags & F_BLUE_SEAT ? 'B' : 'R', sent: link && !!(flags & F_SENT),
           first: flags & F_BLUE_FIRST ? 'B' : 'R', steal: !!(flags & F_STEAL), plays };
}
const gameCode = () => encode(seat);
const roomCode = () => encode(null, false);   // the game alone, as an online room stores it
const addressCode = () => (mode === 'cloud' && room ? `online/${room}/${seat.toLowerCase()}` : gameCode());

function writeCode() {
  const code = addressCode(), push = pushCode;
  pushCode = false;
  if (location.hash.slice(1) === code) return;
  window.history[push ? 'pushState' : 'replaceState'](null, '', '#' + code);
}
/* Rebuild the game from a decoded code by playing its moves; on an illegal move nothing changes. */
function replay(g) {
  const was = { S, history, starter };
  starter = g.first; S = fresh(); history = [];
  for (const [k, [i, v]] of g.plays.entries()) {
    if (!applyPlay(i, v) || (k === 0 && g.steal && !applySteal())) { ({ S, history, starter } = was); return false; }
  }
  return true;
}
function loadCode(code) {
  const g = decode(code);
  if (!g || !replay(g)) return false;
  mode = g.link ? 'link' : 'local';
  seat = g.link ? g.seat : S.turn;
  sent = g.sent ? 'sent' : '';
  base = S.log.length;
  // In link play only your own unsent move can be taken back. If this copy's last move is yours and it isn't
  // marked sent, it's still pending: keep the position before it for undo.
  if (mode === 'link') {
    const before = history.length ? JSON.parse(history[history.length - 1]) : null;
    const lastMover = S.phase === 'over' ? S.turn : other(S.turn);
    history = [];
    if (before && !sent && lastMover === seat) { history = [JSON.stringify(before)]; base = before.log.length; }
  }
  sel = S.phase === 'play' && S.moves === 0 ? 12 : -1;
  return true;
}
/* An address is either a game code or an online room: online/<room id>/<r or b>. */
function openAddress(code) {
  const m = ROOM_HASH.exec(code);
  if (m) { joinRoom(m[1], m[2].toUpperCase()); return true; }
  const wasCloud = mode === 'cloud';
  if (!loadCode(code)) return false;
  if (wasCloud) leaveRoom();
  return true;
}
function setMode(m) {
  if (m === mode || modeLocked()) return;
  if (mode === 'cloud') leaveRoom();
  mode = m;
  // Switching to link or online play hands this device to the player to move.
  seat = S.turn; base = S.log.length; sent = '';
  if (mode !== 'local') history = [];
  if (mode === 'cloud') return startRoom();
  sel = canMove() && S.moves === 0 ? 12 : -1;
  render();
}

/* ---------- Online play ----------
   Each player opens their own link to the room, and both screens follow what the room holds. A change is written
   with a transaction that only goes through if the room still holds the position the change was made from; if
   the other player got in first, this screen simply takes the room's position. */
const ROOM_HASH = /^online\/([a-z2-9]{10})\/([rb])$/;
const ROOM_EVENTS = {
  room(id, val) {
    if (id !== room) return;
    if (!val || typeof val.game !== 'string') {   // no such room, or it was removed
      online.gone = true; online.ready = false; Online.close(); return render();
    }
    online.joined = val.joined || {};
    online.peers = val.online || {};
    online.ready = true;
    syncGame(val.game);
    render();
  },
  connection(id, up) { if (id === room) { online.up = up; render(); } },
  error(id) { if (id === room) { online.ready = false; online.error = 'Couldn’t reach the game server.'; render(); } },
};
function startRoom() {   // a new room for the game on screen, with this device in the seat to move
  room = Online.newId(); resetOnline(); pushCode = true;
  const id = room;
  sel = S.moves === 0 ? 12 : -1;
  Online.create(id, roomCode(), seat, ROOM_EVENTS).catch(() => ROOM_EVENTS.error(id));
  render();
}
function joinRoom(id, s) {
  if (mode === 'cloud' && id === room && s === seat) return;
  if (mode === 'cloud') leaveRoom();
  mode = 'cloud'; room = id; seat = s; base = 0; sent = ''; history = []; S = fresh(); sel = -1;
  resetOnline();
  if (!Online.available) { online.error = 'Online play isn’t set up on this site yet.'; return; }
  Online.open(id, s, ROOM_EVENTS).catch(() => ROOM_EVENTS.error(id));
}
function leaveRoom() { Online.close(); room = ''; resetOnline(); }
function syncGame(code) {   // take the room's position, unless it's the one already on screen
  if (code === roomCode()) return;
  const g = decode(code);
  if (!g || g.link || !replay(g)) return;
  sel = canMove() && S.moves === 0 ? 12 : -1;
}
function commit(prev) {     // send a change made on this screen; `prev` is the position it was made from
  if (mode !== 'cloud' || !room) return;
  const id = room;
  Online.push(prev, roomCode())
    .then(r => { if (id === room && !r.committed && typeof r.game === 'string') { syncGame(r.game); render(); } })
    .catch(() => { if (id !== room) return; const g = Online.lastGame(); if (g) syncGame(g); render(); });
}
function rematch() {        // the next game in the same room, with the other player starting
  const prev = roomCode();
  starter = other(S.first); S = fresh(); history = [];
  sel = canMove() ? 12 : -1;
  render();
  commit(prev);
}
async function invite() {
  const url = location.href.split('#')[0] + `#online/${room}/${opp().toLowerCase()}`;
  const how = await shareLink(url);
  if (how) { online.invited = how; render(); }
}

/* Sending: the phone's share sheet where there is one, otherwise the clipboard.
   During the game only the bare link goes out. The move that ends the game also carries a picture of the final
   board and a line saying who won: attached to the share, or on the clipboard next to the text (apps that take
   images paste the picture, plain text fields paste the text). */
function endLine() {   // the closing message, written by the sender (seat) to their opponent
  const sc = scores(), mine = sc[seat], theirs = sc[other(seat)];
  if (mine > theirs) return `I win, ${mine}–${theirs}! Rematch?`;
  if (theirs > mine) return `You win, ${theirs}–${mine}. Well played!`;
  return `A draw, ${mine}–${theirs}. Rematch?`;
}
async function shareLink(url) {   // 'sent', 'copied' or 'manual'; '' if the share sheet was closed
  if (navigator.share) {
    try { await navigator.share({ url }); return 'sent'; }
    catch (e) { if (e?.name === 'AbortError') return ''; }
  }
  try { await navigator.clipboard.writeText(url); return 'copied'; } catch (_) { return 'manual'; }
}
async function send() {
  if (mode !== 'link' || canMove()) return;
  const url = location.href.split('#')[0] + '#' + encode(other(seat));   // your opponent's copy
  const over = S.phase === 'over';
  if (!over) {
    const how = await shareLink(url);
    if (how) markSent(how);   // closing the share sheet sends nothing
    return;
  }
  const text = `${endLine()}\n${url}`;
  const png = snapshot();
  if (navigator.share) {
    const blob = await png.catch(() => null);   // usually already drawn by render(), so this is instant
    const files = blob ? [new File([blob], 'predictions.png', { type: 'image/png' })] : null;
    // The link goes in the text field: some apps drop the url field when a file comes along.
    const data = files && navigator.canShare?.({ files }) ? { text, files } : { text };
    try { await navigator.share(data); return markSent('sent'); }
    catch (e) { if (e?.name === 'AbortError') return; }
  }
  try {
    // The image is handed over as a promise so Safari keeps the click's permission to write.
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': png, 'text/plain': new Blob([text], { type: 'text/plain' }) })]);
    markSent('copied');
  } catch (_) {
    try { await navigator.clipboard.writeText(text); markSent('copied'); } catch (_) { markSent('manual'); }
  }
}

/* ---------- Picture of the final board ----------
   Drawn on a canvas from the game state, in the page's colours and fonts, for the share that ends the game.
   Kept for the current position so it's ready the moment Send is tapped (share sheets refuse to open after a
   long wait). */
let shot = { code: '', png: null };
function snapshot() {
  const code = encode(other(seat));
  if (shot.code !== code) shot = { code, png: drawBoard() };
  return shot.png;
}
async function drawBoard() {
  const SERIF = '"DM Serif Display", Georgia, serif', SANS = '"Libre Franklin", system-ui, sans-serif';
  await Promise.all([document.fonts.load(`40px ${SERIF}`), document.fonts.load(`800 12px ${SANS}`)]).catch(() => {});
  const INK = '#111111', MUTED = '#5c5c5c', SEL = '#f2f2f2', TONE = { R: '#d0146c', B: '#0b1957' };
  const pad = 28, strip = 16, cellW = 104, boardW = strip + 5 * cellW, W = boardW + 2 * pad;
  const top = 150, H = top + boardW + 56, scale = 2;
  const c = document.createElement('canvas');
  c.width = W * scale; c.height = H * scale;
  const g = c.getContext('2d');
  g.scale(scale, scale);
  g.fillStyle = '#ffffff'; g.fillRect(0, 0, W, H);

  // Masthead and score
  g.fillStyle = INK; g.fillRect(pad, pad - 6, boardW, 1); g.fillRect(pad, pad - 2, boardW, 1);
  g.textBaseline = 'alphabetic';
  g.font = `italic 34px ${SERIF}`; g.textAlign = 'left'; g.fillText('Predictions', pad, pad + 34);
  const sc = scores();
  g.font = `40px ${SERIF}`; g.textAlign = 'right';
  g.fillStyle = TONE.B; g.fillText(String(sc.B), W - pad, pad + 36);
  const bw = g.measureText(String(sc.B)).width;
  g.fillStyle = MUTED; g.fillText('–', W - pad - bw - 8, pad + 36);
  const dw = g.measureText('–').width;
  g.fillStyle = TONE.R; g.fillText(String(sc.R), W - pad - bw - dw - 16, pad + 36);
  g.fillStyle = INK; g.fillRect(pad, pad + 50, boardW, 1);
  // Result: the winner in their colour, the loser underneath
  const win = sc.R > sc.B ? 'R' : sc.B > sc.R ? 'B' : null;
  g.textAlign = 'left';
  g.font = `italic 32px ${SERIF}`; g.fillStyle = win ? TONE[win] : INK;
  g.fillText(win ? `${NAME[win]} wins!` : 'A draw!', pad, pad + 88);
  g.font = `800 12px ${SANS}`; g.fillStyle = MUTED;
  g.fillText((win ? `${NAME[other(win)]} loses, ${sc[other(win)]}–${sc[win]}` : `Nobody loses, ${sc.R}–${sc.B}`).toUpperCase(),
             pad, pad + 110);

  // Board: edge strips show who has each line, then the squares
  const x0 = pad, y0 = top;
  const hatch = (x, y, w, h) => {
    g.save(); g.beginPath(); g.rect(x, y, w, h); g.clip(); g.strokeStyle = INK; g.lineWidth = 1;
    for (let d = -h; d < w; d += 4) { g.beginPath(); g.moveTo(x + d, y + h); g.lineTo(x + d + h, y); g.stroke(); }
    g.restore();
  };
  const paintStrip = (li, x, y, w, h) => {
    const s = S.status[li];
    if (s.decided && !s.winner) return hatch(x, y, w, h);
    g.fillStyle = s.decided ? TONE[s.winner] : SEL; g.fillRect(x, y, w, h);
  };
  g.fillStyle = SEL; g.fillRect(x0, y0, strip, strip);
  for (let k = 0; k < 5; k++) {
    paintStrip(5 + k, x0 + strip + k * cellW, y0, cellW, strip);   // columns, along the top
    paintStrip(k, x0, y0 + strip + k * cellW, strip, cellW);       // rows, down the left
  }
  g.textAlign = 'center'; g.textBaseline = 'middle';
  for (let i = 0; i < 25; i++) {
    const p = S.board[i];
    if (!p) continue;
    const x = x0 + strip + (i % 5) * cellW, y = y0 + strip + Math.floor(i / 5) * cellW;
    g.fillStyle = p.v === X ? MUTED : TONE[p.o];
    g.font = `${p.v === X ? 44 : 50}px ${SERIF}`;
    g.fillText(label(p.v), x + cellW / 2, y + cellW / 2 + 3);
    if (i === S.last) {   // corner mark on the latest move
      g.fillStyle = TONE[p.o];
      g.beginPath(); g.moveTo(x + cellW - 18, y + 6); g.lineTo(x + cellW - 6, y + 6); g.lineTo(x + cellW - 6, y + 18); g.fill();
    }
  }
  g.fillStyle = INK;
  for (let k = 0; k < 5; k++) {   // inner rules; the outer edge is drawn once below
    const at = strip + k * cellW;
    g.fillRect(x0 + at, y0, 1, boardW);                 // vertical rules
    g.fillRect(x0, y0 + at, boardW, 1);                 // horizontal rules
  }
  g.strokeStyle = INK; g.lineWidth = 1; g.strokeRect(x0 + .5, y0 + .5, boardW - 1, boardW - 1);

  // Footer
  g.font = `800 11px ${SANS}`; g.fillStyle = MUTED; g.textAlign = 'right'; g.textBaseline = 'alphabetic';
  g.fillText(location.host.toUpperCase() + location.pathname.replace(/\/$/, '').toUpperCase(), W - pad, H - 22);

  return new Promise((ok, fail) => c.toBlob(b => (b ? ok(b) : fail(new Error('no image'))), 'image/png'));
}
function markSent(how) { base = S.log.length; sent = how; sel = -1; render(); }
window.addEventListener('hashchange', () => {   // a newer link opened in this tab, or the back button
  const code = location.hash.slice(1);
  if (code === addressCode()) return;
  if (openAddress(code)) render(); else writeCode();   // not a game: put the current one back in the address
});

/* ---------- Render ---------- */
const $ = id => document.getElementById(id);
const NAME = { R: 'Pink', B: 'Blue' };
const label = v => (v === X ? '×' : String(v));
const cx = (...p) => p.filter(Boolean).join(' ');

function render() {
  const focusKey = document.activeElement?.dataset?.key;
  const sc = scores();

  $('ptsR').textContent = sc.R;
  $('ptsB').textContent = sc.B;
  const drawn = S.status.filter(s => s.decided && !s.winner).length;
  const open = 10 - sc.R - sc.B - drawn;
  const segs = [...Array(sc.R).fill('R'), ...Array(Math.floor(open / 2)).fill(''), ...Array(drawn).fill('N'),
                ...Array(Math.ceil(open / 2)).fill(''), ...Array(sc.B).fill('B')];
  $('bar').innerHTML = segs.map(c => `<span class="${c}"></span>`).join('');
  $('score').setAttribute('aria-label', `Score: Pink ${sc.R}, Blue ${sc.B}`);
  if (S.phase === 'over') {
    const [cls, text] = sc.R > sc.B ? ['R', `Pink wins, ${sc.R}–${sc.B}`]
                      : sc.B > sc.R ? ['B', `Blue wins, ${sc.B}–${sc.R}`]
                      : ['', `A draw, ${sc.R}–${sc.B}`];
    $('turn').className = cx('turn', 'final', cls);
    $('turn').textContent = text;
  } else {
    $('turn').className = cx('turn', S.turn);
    const whose = mode === 'cloud' && S.turn === seat ? 'Your move' : `${NAME[S.turn]} to move`;
    $('turn').innerHTML = `<span class="dot"></span>${whose}`;
  }

  let html = '<div class="corner"></div>';
  for (let c = 0; c < 5; c++) html += ind(5 + c);
  for (let r = 0; r < 5; r++) {
    html += ind(r);
    for (let c = 0; c < 5; c++) html += cell(r * 5 + c);
  }
  $('board').innerHTML = html;
  $('panel').innerHTML = panel();
  const locked = modeLocked();
  for (const b of document.querySelectorAll('[data-mode]')) {
    const on = b.dataset.mode === mode;
    b.setAttribute('aria-pressed', String(on));
    // once locked, only the mode in play is shown; online play only where Firebase is set up
    b.hidden = (locked && !on) || (b.dataset.mode === 'cloud' && !Online.available && !on);
    b.disabled = locked;
  }
  writeCode();
  if (mode === 'link' && S.phase === 'over') snapshot().catch(() => {});   // have the final picture ready for Send

  // On the board, keyboard focus follows the selection; with nothing selected it lets go,
  // so no stray ring is left on a square that was just played.
  let key = focusKey;
  if (key?.[0] === 'c') key = sel >= 0 ? `c${sel}` : null;
  const target = key && document.querySelector(`[data-key="${key}"]:not(:disabled)`);
  if (target) target.focus();
  else if (focusKey?.[0] === 'c') document.activeElement?.blur();
}

function ind(li) {
  const s = S.status[li];
  return `<div class="${cx('ind', LINES[li].kind, s.decided && (s.winner ?? 'N'))}" aria-hidden="true"></div>`;
}

function cell(i) {
  const p = S.board[i];
  const name = `${'abcde'[i % 5]}${Math.floor(i / 5) + 1}`;
  const playing = canMove();
  if (p) {
    const cls = cx('sq', p.o, p.v === X && 'x', i === S.last && 'last', playing && i === sel && 'sel');
    return `<button class="${cls}" data-key="c${i}" data-i="${i}" aria-label="${name}, ${NAME[p.o]} ${label(p.v)}">${label(p.v)}</button>`;
  }
  const cls = cx('sq', playing && 'can', playing && i === sel && 'sel');
  return `<button class="${cls}" data-key="c${i}" data-i="${i}" aria-label="${name}, empty"${playing ? '' : ' disabled'}></button>`;
}

const UNDO = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/></svg>';
const undoBtn = () => `<button class="k undo" data-action="undo" data-key="undo" aria-label="Undo" title="${mode === 'link' ? 'Take back your unsent move (U)' : mode === 'cloud' ? 'Take back your move (U)' : 'Undo (U)'}"${canUndo() ? '' : ' disabled'}>${UNDO}</button>`;
const SENT_LABEL = { sent: 'Sent · send again', copied: 'Link copied · copy again', manual: 'Copying failed · try again' };

const INVITE_LABEL = { sent: 'Invite sent · send again', copied: 'Invite link copied · copy again', manual: 'Copying failed · try again' };

function panel() {
  if (mode !== 'cloud') return gamePanel();
  if (online.gone) {
    return `<p class="note">This online game can’t be found.</p><div class="pal sub"><button class="k word wide" data-action="leave" data-key="leave">Start a new game</button></div>`;
  }
  if (!online.ready) return `<p class="note">${online.error || 'Connecting…'}</p>`;
  return gamePanel() + cloudRow();
}
function cloudRow() {   // under the controls in online play: the invite until it's taken up, then connection news
  const them = NAME[opp()];
  if (!online.joined[opp()]) {
    const text = online.invited ? INVITE_LABEL[online.invited] : `Invite ${them}`;
    return `<div class="pal sub"><button class="k word wide" data-action="invite" data-key="invite" title="Send ${them} their link to this game">${text}</button></div>`;
  }
  if (!online.up) return '<p class="note">Connection lost · reconnecting…</p>';
  if (!online.peers[opp()]) return `<p class="note">${them} isn’t on the page right now</p>`;
  return '';
}

function gamePanel() {
  // Link play: after your move the board waits until you send it; after sending, until the reply comes.
  if (pending()) {
    return `<div class="pal"><button class="k word armed wide" data-action="send" data-key="send" title="Send this position to your opponent (Enter)">Send move</button>${undoBtn()}</div>`;
  }
  if (mode === 'link' && S.phase === 'play' && S.turn !== seat) {   // waiting for the reply
    const text = sent ? SENT_LABEL[sent] : `Send to ${NAME[other(seat)]}`;
    return `<div class="pal"><button class="k word wide" data-action="send" data-key="send" title="Send ${NAME[other(seat)]} their copy of the game">${text}</button>${undoBtn()}</div>`;
  }
  if (mode === 'cloud' && S.phase === 'play' && S.turn !== seat) {
    return `<div class="pal"><button class="k word wide" disabled>Waiting for ${NAME[opp()]}</button>${undoBtn()}</div>`;
  }
  if (S.phase === 'over') {
    return `<div class="pal"><button class="k word armed" data-action="again" data-key="again">Play again</button>${undoBtn()}</div>`;
  }
  const armed = sel >= 0 && !S.board[sel];
  const keys = VALUES.map(v => {
    const ok = armed && isLegal(S.board, sel, v);
    return `<button class="${cx('k', armed && 'armed')}" data-action="play" data-v="${v}" data-key="v${v}" aria-label="Place ${label(v)}"${ok ? '' : ' disabled'}>${label(v)}</button>`;
  }).join('');
  const stealRow = canSteal() && canMove()
    ? `<div class="pal sub"><button class="k word" data-action="steal" data-key="steal" title="Take ${NAME[S.first]}'s opening move as your own (S)">Steal opening move</button></div>`
    : '';
  return `<div class="pal">${keys}${undoBtn()}</div>${stealRow}`;
}

/* ---------- Input ---------- */
$('board').addEventListener('click', e => {
  const b = e.target.closest('.sq.can');
  if (!b) return;
  const i = +b.dataset.i;
  sel = sel === i ? -1 : i;
  render();
});
$('panel').addEventListener('click', e => {
  const b = e.target.closest('button[data-action]');
  if (!b || b.disabled) return;
  switch (b.dataset.action) {
    case 'play': play(sel, +b.dataset.v); break;
    case 'steal': steal(); break;
    case 'again': if (mode === 'cloud') rematch(); else { starter = other(S.first); newGame(); } break;
    case 'invite': invite(); break;
    case 'leave': newGame(); break;
    case 'undo': undo(); break;
    case 'send': send(); break;
  }
});
$('new').addEventListener('click', newGame);
for (const b of document.querySelectorAll('[data-mode]')) b.addEventListener('click', () => setMode(b.dataset.mode));

const KEYS = { 1: 1, 2: 2, 3: 3, 4: 4, 5: 5, x: X, X: X };
const ARROWS = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] };
const clamp = n => Math.min(4, Math.max(0, n));
document.addEventListener('keydown', e => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const k = e.key;
  if (k === 'z' || k === 'u' || k === 'U') return undo();
  if (k === 'Enter' && pending() && !e.target.closest?.('button')) return send();
  if (!canMove()) return;
  if (k === 's' || k === 'S') return steal();
  if (k === 'Escape') { sel = -1; return render(); }
  if (k in KEYS) return play(sel, KEYS[k]);
  const d = ARROWS[k];
  if (!d) return;
  e.preventDefault();
  sel = sel < 0 ? (S.last >= 0 ? S.last : 12)
                : clamp(Math.floor(sel / 5) + d[0]) * 5 + clamp((sel % 5) + d[1]);
  render();
});

if (!openAddress(location.hash.slice(1))) S = fresh();
render();

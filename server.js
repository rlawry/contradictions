const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const os = require('os');
const questions = require('./questions.json');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = 3000;
const ROUNDS = 10;
const ANSWER_TIMEOUT_MS = 15000;
const RESULT_PAUSE_MS = 3000;
const LOBBY_WAIT_MS = 60000;   // seconds after first join before matchmaking fires
const CPU_OFFER_MS  = 45000;   // seconds alone before CPU offer appears

// ── Room & lobby state ────────────────────────────────────────────────────────
let roomCode = null;
const queue = [];
const matches = {};
const cpuOfferTimers = {};   // socketId → timeout

let lobbyTimer     = null;
let lobbyStartTime = null;
let lobbyFired     = false;

function generateCode() {
  return Math.random().toString(36).substring(2, 6).toUpperCase();
}

function getLocalIP() {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) {
      if (net.family === 'IPv4' && !net.internal) return net.address;
    }
  }
  return 'localhost';
}

// ── Matchmaking ───────────────────────────────────────────────────────────────
function tryMatch() {
  while (queue.length >= 2) {
    const [a, b] = queue.splice(0, 2);
    clearCPUOffer(a);
    clearCPUOffer(b);
    createMatch(a, b);
  }
}

function startCPUOfferTimer(socket) {
  clearCPUOffer(socket);
  cpuOfferTimers[socket.id] = setTimeout(() => {
    if (queue.includes(socket)) socket.emit('offer-cpu');
  }, CPU_OFFER_MS);
}

function clearCPUOffer(socket) {
  clearTimeout(cpuOfferTimers[socket.id]);
  delete cpuOfferTimers[socket.id];
}

function createMatch(socketA, socketB) {
  const matchId = Math.random().toString(36).substring(2, 8);
  const isCPU = socketB === null;

  const match = {
    id: matchId,
    players: [
      { socket: socketA, name: socketA.playerName, score: 0 },
      { socket: isCPU ? null : socketB, name: isCPU ? 'CPU' : socketB.playerName, score: 0, isCPU }
    ],
    round: 0,
    questionOrder: shuffleIndices(questions.length),
    state: 'waiting',
    buzzed: null,
    timer: null,
    cpuTimeout: null,
    cpuReadyTimeout: null,
    readyPlayers: new Set(),
    displayFlip: false,
    displayOptions: []
  };

  matches[matchId] = match;
  socketA.matchId = matchId;
  socketA.playerIndex = 0;
  socketA.join(matchId);

  if (!isCPU) {
    socketB.matchId = matchId;
    socketB.playerIndex = 1;
    socketB.join(matchId);
  }

  io.to(matchId).emit('matched', {
    opponent: isCPU ? 'CPU' : socketB.playerName,
    isCPU,
    rounds: ROUNDS
  });

  setTimeout(() => startRound(match), 1500);
}

// ── Game loop ─────────────────────────────────────────────────────────────────
function shuffleIndices(n) {
  const arr = Array.from({ length: n }, (_, i) => i);
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function currentQuestion(match) {
  return questions[match.questionOrder[match.round % match.questionOrder.length]];
}

function startRound(match) {
  if (match.round >= ROUNDS) return endMatch(match);

  const q = currentQuestion(match);
  match.state = 'ready-wait';
  match.buzzed = null;
  match.readyPlayers = new Set();

  const flip = Math.random() < 0.5;
  match.displayFlip = flip;
  match.displayOptions = flip ? [q.options[1], q.options[0]] : [q.options[0], q.options[1]];

  // Send the prompt only — options are withheld until both players click Ready.
  io.to(match.id).emit('question-prompt', {
    round: match.round + 1,
    prompt: q.prompt
  });

  // CPU "reads" the prompt for 2–5 seconds, then clicks Ready.
  if (match.players[1].isCPU) {
    match.cpuReadyTimeout = setTimeout(() => {
      if (match.state === 'ready-wait') handleReady(match, 1);
    }, 2000 + Math.random() * 3000);
  }
}

function handleReady(match, playerIndex) {
  if (match.state !== 'ready-wait') return;
  match.readyPlayers.add(playerIndex);

  // Tell everyone who has readied (for the "opponent is ready" indicator).
  io.to(match.id).emit('player-readied', { playerIndex });

  const bothReady = match.players[1].isCPU
    ? match.readyPlayers.has(0)          // only human needs to click for CPU match
    : match.readyPlayers.size === 2;

  if (bothReady) revealOptions(match);
}

function revealOptions(match) {
  clearTimeout(match.cpuReadyTimeout);
  match.state = 'presenting';

  io.to(match.id).emit('options-reveal', {
    options: match.displayOptions,
    timeLimit: ANSWER_TIMEOUT_MS
  });

  match.timer = setTimeout(() => {
    if (match.state === 'presenting' || match.state === 'steal') {
      resolveRound(match, null, null);
    }
  }, ANSWER_TIMEOUT_MS);

  scheduleCPU(match, 'presenting');
}

function scheduleCPU(match, phase) {
  const cpu = match.players[1];
  if (!cpu.isCPU) return;

  const accuracy = phase === 'presenting' ? 0.65 : 0.45;
  const delay = phase === 'presenting'
    ? 6000  + Math.random() * 6000   // 6–12s
    : 4000  + Math.random() * 4000;  // 4–8s

  match.cpuTimeout = setTimeout(() => {
    if (match.state !== phase) return;

    const q = currentQuestion(match);
    const contradictionDisplayIndex = match.displayFlip
      ? (q.contradiction === 0 ? 1 : 0)
      : q.contradiction;

    const correct = Math.random() < accuracy;
    const chosen = correct ? contradictionDisplayIndex : (contradictionDisplayIndex === 0 ? 1 : 0);

    processAnswer(match, 1, chosen);
  }, delay);
}

function processAnswer(match, playerIndex, chosenDisplayIndex) {
  if (match.state !== 'presenting' && match.state !== 'steal') return;

  const q = currentQuestion(match);
  const contradictionDisplayIndex = match.displayFlip
    ? (q.contradiction === 0 ? 1 : 0)
    : q.contradiction;
  const correct = chosenDisplayIndex === contradictionDisplayIndex;

  if (match.state === 'presenting') {
    if (match.buzzed !== null) return;

    match.buzzed = playerIndex;

    if (correct) {
      clearTimeout(match.timer);
      clearTimeout(match.cpuTimeout);
      match.players[playerIndex].score += 100;
      resolveRound(match, playerIndex, true);
    } else {
      match.state = 'steal';
      const stealPlayerIndex = playerIndex === 0 ? 1 : 0;

      io.to(match.id).emit('steal-chance', {
        missedBy: match.players[playerIndex].name,
        stealPlayer: match.players[stealPlayerIndex].name,
        stealPlayerIndex,
        timeLimit: ANSWER_TIMEOUT_MS
      });

      clearTimeout(match.timer);
      match.timer = setTimeout(() => {
        if (match.state === 'steal') resolveRound(match, null, null);
      }, ANSWER_TIMEOUT_MS);

      scheduleCPU(match, 'steal');
    }
  } else if (match.state === 'steal') {
    const stealPlayerIndex = match.buzzed === 0 ? 1 : 0;
    if (playerIndex !== stealPlayerIndex) return;

    clearTimeout(match.timer);
    clearTimeout(match.cpuTimeout);

    if (correct) {
      match.players[playerIndex].score += 100;
      resolveRound(match, playerIndex, true);
    } else {
      resolveRound(match, null, false);
    }
  }
}

function resolveRound(match, winnerIndex, wasCorrect) {
  clearTimeout(match.timer);
  clearTimeout(match.cpuTimeout);
  clearTimeout(match.cpuReadyTimeout);
  match.state = 'result';

  const q = currentQuestion(match);
  const contradictionDisplayIndex = match.displayFlip
    ? (q.contradiction === 0 ? 1 : 0)
    : q.contradiction;

  io.to(match.id).emit('round-result', {
    winner: winnerIndex !== null ? match.players[winnerIndex].name : null,
    correctIndex: contradictionDisplayIndex,
    scores: match.players.map(p => ({ name: p.name, score: p.score })),
    round: match.round + 1,
    wasTimeout: winnerIndex === null && wasCorrect === null
  });

  match.round++;
  setTimeout(() => startRound(match), RESULT_PAUSE_MS);
}

function endMatch(match) {
  match.state = 'done';
  const [p0, p1] = match.players;
  let winner = null;
  if (p0.score > p1.score) winner = p0.name;
  else if (p1.score > p0.score) winner = p1.name;

  io.to(match.id).emit('game-over', {
    winner,
    scores: match.players.map(p => ({ name: p.name, score: p.score }))
  });

  delete matches[match.id];
}

// ── Socket events ─────────────────────────────────────────────────────────────
io.on('connection', (socket) => {

  socket.on('join', ({ code, name }) => {
    if (code.toUpperCase() !== roomCode) {
      socket.emit('join-error', 'Invalid room code.');
      return;
    }
    // Ignore if this socket is already queued or in a match.
    if (queue.includes(socket) || socket.matchId !== undefined) return;

    socket.playerName = name.trim().substring(0, 20) || 'Student';
    queue.push(socket);

    if (!lobbyFired) {
      // Start the lobby countdown on first join.
      if (!lobbyTimer) {
        lobbyStartTime = Date.now();
        lobbyTimer = setTimeout(() => {
          lobbyFired = true;
          lobbyTimer = null;
          tryMatch();
          // Any player left alone after the lobby fires gets a CPU offer.
          queue.forEach(s => startCPUOfferTimer(s));
        }, LOBBY_WAIT_MS);
      }
      const remaining = Math.max(0, LOBBY_WAIT_MS - (Date.now() - lobbyStartTime));
      socket.emit('queued', { position: queue.length, countdown: remaining });
      io.emit('queue-update', { waiting: queue.length, countdown: remaining });
    } else {
      // Lobby already fired — match immediately if possible, else offer CPU after a wait.
      socket.emit('queued', { position: queue.length, countdown: 0 });
      io.emit('queue-update', { waiting: queue.length, countdown: 0 });
      if (queue.length >= 2) {
        tryMatch();
      } else {
        startCPUOfferTimer(socket);
      }
    }
  });

  socket.on('player-ready', () => {
    if (socket.matchId === undefined) return;
    const match = matches[socket.matchId];
    if (!match) return;
    handleReady(match, socket.playerIndex);
  });

  socket.on('choose-cpu', () => {
    clearCPUOffer(socket);
    const qi = queue.indexOf(socket);
    if (qi !== -1) {
      queue.splice(qi, 1);
      createMatch(socket, null);
    }
  });

  socket.on('choose-wait', () => {
    // Reset their offer timer for another round.
    startCPUOfferTimer(socket);
  });

  socket.on('answer', ({ chosenIndex }) => {
    if (socket.matchId === undefined) return;
    const match = matches[socket.matchId];
    if (!match) return;
    processAnswer(match, socket.playerIndex, chosenIndex);
  });

  socket.on('disconnect', () => {
    clearCPUOffer(socket);
    const qi = queue.indexOf(socket);
    if (qi !== -1) queue.splice(qi, 1);

    if (socket.matchId) {
      const match = matches[socket.matchId];
      if (match && match.state !== 'done') {
        clearTimeout(match.timer);
        clearTimeout(match.cpuTimeout);
        clearTimeout(match.cpuReadyTimeout);
        const survivorIndex = socket.playerIndex === 0 ? 1 : 0;
        const survivor = match.players[survivorIndex];
        if (survivor && survivor.socket) survivor.socket.emit('opponent-left');
        delete matches[socket.matchId];
      }
    }
  });
});

// ── Reset ─────────────────────────────────────────────────────────────────────
function resetAll() {
  // Kill all active matches.
  for (const matchId of Object.keys(matches)) {
    const match = matches[matchId];
    clearTimeout(match.timer);
    clearTimeout(match.cpuTimeout);
    clearTimeout(match.cpuReadyTimeout);
    delete matches[matchId];
  }

  // Clear the queue and all CPU offer timers.
  for (const socket of queue) clearCPUOffer(socket);
  queue.length = 0;

  // Reset lobby state.
  clearTimeout(lobbyTimer);
  lobbyTimer = null;
  lobbyStartTime = null;
  lobbyFired = false;

  // New room code.
  roomCode = generateCode();

  // Tell every connected client to reload.
  io.emit('force-reset');
}

app.post('/host/reset', (req, res) => {
  resetAll();
  res.redirect('/host');
});

// ── Static files & start ──────────────────────────────────────────────────────
app.get('/host', (req, res) => {
  const ip = getLocalIP();
  const studentUrl = `http://${ip}:${PORT}`;
  const activeMatches = Object.keys(matches).length;
  const lobbySecs = lobbyFired ? 0 : Math.max(0, Math.ceil((LOBBY_WAIT_MS - (Date.now() - (lobbyStartTime || Date.now()))) / 1000));
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="refresh" content="10">
  <title>Host - Spot the Contradiction</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link href="https://fonts.googleapis.com/css2?family=Barlow:wght@700;800;900&display=swap" rel="stylesheet">
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    body { background: #ffffff; color: #0a0a0a;
           font-family: 'Barlow', Arial, Helvetica, sans-serif; font-weight: 700;
           display: flex; flex-direction: column; align-items: center;
           justify-content: center; min-height: 100vh; gap: 1.5rem; text-align: center; padding: 1rem; }
    h1  { font-size: 1rem; font-weight: 800; text-transform: uppercase; letter-spacing: 0.12em; color: #444; }
    .code { font-size: 6rem; font-weight: 900; letter-spacing: 0.2em; color: #003eca; line-height: 1; }
    .url  { font-size: 1.7rem; font-weight: 900; color: #0a0a0a; }
    .stat { font-size: 0.95rem; font-weight: 700; color: #444; }
    .divider { width: 80%; border: none; border-top: 3px solid #0a0a0a; }
    .lobby { font-size: 1rem; font-weight: 800; color: #92400e; }
    .btn-reset { margin-top: 0.5rem; padding: 0.75rem 2rem; font-size: 1rem; font-weight: 900;
                 font-family: inherit; background: #b80000; color: #fff;
                 border: 3px solid #0a0a0a; border-radius: 0; cursor: pointer; letter-spacing: 0.05em; }
    .btn-reset:hover { background: #8b0000; }
  </style>
</head>
<body>
  <h1>Student URL</h1>
  <div class="url">${studentUrl}</div>
  <hr class="divider">
  <h1>Room Code</h1>
  <div class="code">${roomCode}</div>
  <hr class="divider">
  <div class="stat">${queue.length} in queue &nbsp;|&nbsp; ${activeMatches} active match${activeMatches !== 1 ? 'es' : ''}</div>
  ${lobbySecs > 0 ? `<div class="lobby">Matchmaking in ${lobbySecs}s</div>` : '<div class="stat">Matchmaking open</div>'}
  <div class="stat" style="font-size:0.8rem">auto-refreshes every 10s</div>
  <hr class="divider">
  <form method="POST" action="/host/reset" onsubmit="return confirm('Kill all games and generate a new room code?')">
    <button type="submit" class="btn-reset">Reset Game</button>
  </form>
</body>
</html>`);
});

app.use(express.static('public'));

server.listen(PORT, () => {
  roomCode = generateCode();
  const ip = getLocalIP();
  const lobbySecs = LOBBY_WAIT_MS / 1000;
  console.log('\n========================================');
  console.log('   SPOT THE CONTRADICTION -- SERVER     ');
  console.log('========================================');
  console.log(`  URL:        http://${ip}:${PORT}`);
  console.log(`  Room Code:  ${roomCode}`);
  console.log(`  Lobby:      ${lobbySecs}s after first join`);
  console.log('========================================\n');
  console.log('Share the URL and room code with students.');
  console.log(`Matchmaking starts ${lobbySecs}s after the first student joins.`);
  console.log('Students must be on the same WiFi network.\n');
  console.log('Waiting for players...\n');
});

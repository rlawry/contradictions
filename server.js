const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const os = require('os');
const localtunnel = require('localtunnel');
const questions = require('./questions.json');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] }
});

const PORT = 3000;
const ROUNDS = 10;
const ANSWER_TIMEOUT_MS = 15000;
const RESULT_PAUSE_MS = 3000;

// ── Room state ────────────────────────────────────────────────────────────────
let roomCode = null;
const queue = [];
const matches = {};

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

// ── Tunnel startup ────────────────────────────────────────────────────────────
async function startTunnel(code) {
  // Try to claim a subdomain matching the room code (e.g. ugvh.loca.lt)
  // so students only need to type the 4-char code on GitHub Pages.
  // Falls back to a random subdomain if taken.
  let tunnel;
  try {
    tunnel = await localtunnel({ port: PORT, subdomain: code.toLowerCase() });
  } catch {
    tunnel = await localtunnel({ port: PORT });
  }

  tunnel.on('error', err => console.error('Tunnel error:', err.message));
  tunnel.on('close', () => console.log('\nTunnel closed. Restart the server to reconnect.\n'));

  // Session key: last 4 chars = room code, everything before last hyphen = subdomain
  // If subdomain === roomCode (we claimed it), key is just the room code.
  const subdomain = tunnel.url.replace('https://', '').replace('.loca.lt', '');
  const sessionKey = subdomain.toLowerCase() === code.toLowerCase()
    ? code
    : `${subdomain}-${code}`;

  const ip = getLocalIP();
  console.log('\n========================================');
  console.log('   SPOT THE CONTRADICTION -- SERVER     ');
  console.log('========================================');
  console.log(`  Local URL:   http://${ip}:${PORT}`);
  console.log(`  Room Code:   ${code}  (for local play)`);
  console.log('----------------------------------------');
  console.log(`  GitHub Pages session key:`);
  console.log(`  >>> ${sessionKey} <<<`);
  console.log('========================================\n');
  console.log('Local play:  students visit the URL above and enter the room code.');
  console.log('GitHub Pages: students enter the session key shown above.\n');
  console.log('Waiting for players...\n');
}

// ── Matchmaking ───────────────────────────────────────────────────────────────
function tryMatch() {
  while (queue.length >= 2) {
    const [a, b] = queue.splice(0, 2);
    createMatch(a, b);
  }
  if (queue.length === 1) {
    const player = queue.splice(0, 1)[0];
    createMatch(player, null);
  }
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
    cpuTimeout: null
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
  match.state = 'presenting';
  match.buzzed = null;

  const flip = Math.random() < 0.5;
  match.displayFlip = flip;
  const displayOptions = flip ? [q.options[1], q.options[0]] : [q.options[0], q.options[1]];

  io.to(match.id).emit('question', {
    round: match.round + 1,
    prompt: q.prompt,
    options: displayOptions,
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
    ? 1500 + Math.random() * 2500
    : 1000 + Math.random() * 1500;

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
    socket.playerName = name.trim().substring(0, 20) || 'Student';
    queue.push(socket);
    socket.emit('queued', { position: queue.length });
    tryMatch();
  });

  socket.on('answer', ({ chosenIndex }) => {
    if (socket.matchId === undefined) return;
    const match = matches[socket.matchId];
    if (!match) return;
    processAnswer(match, socket.playerIndex, chosenIndex);
  });

  socket.on('disconnect', () => {
    const qi = queue.indexOf(socket);
    if (qi !== -1) queue.splice(qi, 1);

    if (socket.matchId) {
      const match = matches[socket.matchId];
      if (match && match.state !== 'done') {
        clearTimeout(match.timer);
        clearTimeout(match.cpuTimeout);
        const survivorIndex = socket.playerIndex === 0 ? 1 : 0;
        const survivor = match.players[survivorIndex];
        if (survivor && survivor.socket) {
          survivor.socket.emit('opponent-left');
        }
        delete matches[socket.matchId];
      }
    }
  });
});

// ── Ping endpoint (helps GitHub Pages client prime the loca.lt tunnel) ────────
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  next();
});
app.get('/ping', (req, res) => res.json({ ok: true }));
app.use(express.static('public'));

// ── Start ─────────────────────────────────────────────────────────────────────
server.listen(PORT, () => {
  roomCode = generateCode();
  startTunnel(roomCode);
});

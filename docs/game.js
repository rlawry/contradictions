// Socket is created dynamically after the session key is parsed.
let socket = null;
let myName = '';
let oppName = '';
let canAnswer = false;
let stealMode = false;

// ── Screens ───────────────────────────────────────────────────────────────────
function show(id) {
  document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
  document.getElementById(id).classList.add('active');
}

function showError(msg) {
  show('screen-join');
  const el = document.getElementById('join-error');
  el.textContent = msg;
  el.classList.remove('hidden');
}

// ── Session key parsing ───────────────────────────────────────────────────────
// Key format: "subdomain-ROOMCODE" where ROOMCODE is always the last 4 chars.
// If the key is exactly 4 chars, the subdomain equals the room code (clean case).
// Examples:  "UGVH"  →  subdomain=ugvh, room=UGVH
//            "happy-lion-42-UGVH"  →  subdomain=happy-lion-42, room=UGVH
function parseKey(raw) {
  const key = raw.trim();
  if (!key) return null;

  if (key.length === 4) {
    return { subdomain: key.toLowerCase(), roomCode: key.toUpperCase() };
  }

  const lastHyphen = key.lastIndexOf('-');
  if (lastHyphen === -1 || lastHyphen === key.length - 1) return null;

  const roomCode = key.substring(lastHyphen + 1).toUpperCase();
  const subdomain = key.substring(0, lastHyphen).toLowerCase();
  return { subdomain, roomCode };
}

// ── Join form ─────────────────────────────────────────────────────────────────
document.getElementById('join-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const rawKey = document.getElementById('input-key').value;
  const name = document.getElementById('input-name').value.trim();

  if (!name) { showError('Please enter your name.'); return; }

  const parsed = parseKey(rawKey);
  if (!parsed) { showError('Invalid session key. Ask your teacher for the key.'); return; }

  myName = name;
  show('screen-connecting');
  document.getElementById('connect-status').textContent = 'Reaching the game server…';

  const serverUrl = `https://${parsed.subdomain}.loca.lt`;

  // Prime the loca.lt tunnel to avoid the bypass warning page.
  try {
    await fetch(`${serverUrl}/ping`, { mode: 'cors' });
  } catch {
    // Non-fatal — socket.io will attempt connection regardless.
  }

  socket = io(serverUrl, {
    transports: ['websocket', 'polling'],
    reconnectionAttempts: 3,
    timeout: 10000
  });

  socket.on('connect', () => {
    document.getElementById('connect-status').textContent = 'Connected! Joining game…';
    socket.emit('join', { code: parsed.roomCode, name: myName });
  });

  socket.on('connect_error', () => {
    showError('Could not reach the server. Check the session key and try again.');
    socket.disconnect();
    socket = null;
  });

  socket.on('join-error', (msg) => showError(msg));

  socket.on('queued', ({ position }) => {
    show('screen-queue');
    document.getElementById('queue-status').textContent =
      `You're #${position} in the queue. Matchmaking soon…`;
  });

  socket.on('matched', ({ opponent }) => {
    oppName = opponent;
    document.getElementById('hud-your-name').textContent = myName;
    document.getElementById('hud-opp-name').textContent = oppName;
    updateScores([{ score: 0 }, { score: 0 }]);
    show('screen-game');
  });

  socket.on('question', ({ round, prompt, options, timeLimit }) => {
    canAnswer = true;
    stealMode = false;

    document.getElementById('hud-round').textContent = `Round ${round} / 10`;
    document.getElementById('question-text').textContent = prompt;
    document.getElementById('game-feedback').classList.add('hidden');
    document.getElementById('phase-label').classList.add('hidden');

    ['btn-0', 'btn-1'].forEach((id, i) => {
      const btn = document.getElementById(id);
      btn.textContent = options[i];
      btn.disabled = false;
      btn.className = 'option-btn';
    });

    show('screen-game');
    startTimer(timeLimit);
  });

  socket.on('steal-chance', ({ missedBy, stealPlayer, stealPlayerIndex, timeLimit }) => {
    stealMode = true;
    const iAmStealer = stealPlayer === myName;
    canAnswer = iAmStealer;

    const label = document.getElementById('phase-label');
    label.textContent = iAmStealer
      ? `${missedBy} missed — YOUR CHANCE TO STEAL!`
      : `${missedBy} missed — ${stealPlayer} can steal…`;
    label.className = 'phase-label ' + (iAmStealer ? 'steal-yours' : 'steal-theirs');
    label.classList.remove('hidden');

    if (!iAmStealer) {
      ['btn-0', 'btn-1'].forEach(id => { document.getElementById(id).disabled = true; });
    }

    clearTimer();
    startTimer(timeLimit);
  });

  socket.on('round-result', ({ winner, correctIndex, scores, round, wasTimeout }) => {
    clearTimer();
    canAnswer = false;

    ['btn-0', 'btn-1'].forEach((id, i) => {
      const btn = document.getElementById(id);
      btn.disabled = true;
      btn.classList.toggle('correct', i === correctIndex);
      btn.classList.toggle('wrong', i !== correctIndex);
    });

    updateScores(scores);

    let title, body;
    if (wasTimeout) {
      title = "Time's Up!";
      body = 'No one answered in time. No points awarded.';
    } else if (winner) {
      const isMe = winner === myName;
      title = isMe ? 'You got it!' : `${winner} got it!`;
      body = isMe ? '+100 points!' : `${winner} earns 100 points.`;
    } else {
      title = 'Missed by both!';
      body = 'No points this round.';
    }

    document.getElementById('result-title').textContent = title;
    document.getElementById('result-body').textContent = body;
    document.getElementById('result-scores').innerHTML = scores
      .map(p => `<div class="score-row"><span>${p.name}</span><span>${p.score}</span></div>`)
      .join('');
    document.getElementById('result-next').textContent =
      round < 10 ? 'Next round starting…' : 'Game ending…';

    show('screen-result');
  });

  socket.on('game-over', ({ winner, scores }) => {
    clearTimer();
    const isMe = winner === myName;
    const tied = winner === null;

    document.getElementById('gameover-title').textContent =
      tied ? "It's a Tie!" : (isMe ? 'You Win!' : `${winner} Wins!`);

    document.getElementById('gameover-scores').innerHTML = scores
      .map(p => `<div class="final-row ${p.name === winner ? 'winner-row' : ''}">
        <span>${p.name}</span><span>${p.score} pts</span>
      </div>`).join('');

    show('screen-gameover');
  });

  socket.on('opponent-left', () => {
    clearTimer();
    document.getElementById('gameover-title').textContent = 'Opponent Disconnected';
    document.getElementById('gameover-scores').innerHTML =
      '<p>Your opponent left the game. You win by default.</p>';
    show('screen-gameover');
  });
});

// ── Answer buttons ────────────────────────────────────────────────────────────
document.querySelectorAll('.option-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    if (!canAnswer || !socket) return;
    canAnswer = false;
    socket.emit('answer', { chosenIndex: parseInt(btn.dataset.index) });

    ['btn-0', 'btn-1'].forEach(id => { document.getElementById(id).disabled = true; });

    const fb = document.getElementById('game-feedback');
    fb.textContent = stealMode ? 'Steal attempt sent!' : 'Answer locked in!';
    fb.classList.remove('hidden');
  });
});

// ── Play again ────────────────────────────────────────────────────────────────
document.getElementById('btn-play-again').addEventListener('click', () => location.reload());

// ── Timer ─────────────────────────────────────────────────────────────────────
function startTimer(ms) {
  const bar = document.getElementById('timer-bar');
  bar.style.transition = 'none';
  bar.style.width = '100%';
  requestAnimationFrame(() => requestAnimationFrame(() => {
    bar.style.transition = `width ${ms}ms linear`;
    bar.style.width = '0%';
  }));
}

function clearTimer() {
  const bar = document.getElementById('timer-bar');
  bar.style.transition = 'none';
  bar.style.width = '100%';
}

// ── Scores ────────────────────────────────────────────────────────────────────
function updateScores(scores) {
  document.getElementById('hud-your-score').textContent = scores[0]?.score ?? 0;
  document.getElementById('hud-opp-score').textContent = scores[1]?.score ?? 0;
}

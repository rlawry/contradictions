const socket = io();

// ── State ─────────────────────────────────────────────────────────────────────
let myName = '';
let oppName = '';
let myIndex = -1;
let scores = [0, 0];
let timerInterval = null;
let canAnswer = false;
let stealMode = false;
let iAmStealer = false;

// ── Screens ───────────────────────────────────────────────────────────────────
function show(id) {
  document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
  document.getElementById(id).classList.add('active');
}

// ── Join form ─────────────────────────────────────────────────────────────────
document.getElementById('join-form').addEventListener('submit', e => {
  e.preventDefault();
  const code = document.getElementById('input-code').value.trim().toUpperCase();
  const name = document.getElementById('input-name').value.trim();
  if (!code || !name) return;
  myName = name;
  socket.emit('join', { code, name });
  show('screen-queue');
});

// ── Socket events ─────────────────────────────────────────────────────────────
socket.on('error', msg => {
  show('screen-join');
  const el = document.getElementById('join-error');
  el.textContent = msg;
  el.classList.remove('hidden');
});

socket.on('queued', ({ position }) => {
  document.getElementById('queue-status').textContent =
    `You're #${position} in the queue. Matchmaking soon…`;
});

socket.on('queue-update', ({ waiting }) => {
  document.getElementById('queue-status').textContent =
    `${waiting} player${waiting !== 1 ? 's' : ''} waiting for a match…`;
});

socket.on('matched', ({ opponent, isCPU, rounds }) => {
  oppName = opponent;
  myIndex = 0; // server assigns; updated below
  document.getElementById('hud-your-name').textContent = myName;
  document.getElementById('hud-opp-name').textContent = oppName;
  updateScores([0, 0]);
  show('screen-game');
});

socket.on('question', ({ round, prompt, options, timeLimit }) => {
  canAnswer = true;
  stealMode = false;
  iAmStealer = false;

  document.getElementById('hud-round').textContent = `Round ${round} / 10`;
  document.getElementById('question-text').textContent = prompt;
  document.getElementById('game-feedback').classList.add('hidden');

  const phaseLabel = document.getElementById('phase-label');
  phaseLabel.classList.add('hidden');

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
  iAmStealer = (stealPlayer === myName);
  canAnswer = iAmStealer;

  const phaseLabel = document.getElementById('phase-label');
  phaseLabel.textContent = iAmStealer
    ? `${missedBy} missed! YOUR CHANCE TO STEAL!`
    : `${missedBy} missed — ${stealPlayer} can steal…`;
  phaseLabel.classList.remove('hidden');
  phaseLabel.className = 'phase-label ' + (iAmStealer ? 'steal-yours' : 'steal-theirs');

  if (!iAmStealer) {
    ['btn-0', 'btn-1'].forEach(id => {
      document.getElementById(id).disabled = true;
    });
  }

  clearTimer();
  startTimer(timeLimit);
});

socket.on('round-result', ({ winner, correctIndex, scores: newScores, round, wasTimeout }) => {
  clearTimer();
  canAnswer = false;

  // Highlight correct/wrong on game screen briefly
  ['btn-0', 'btn-1'].forEach((id, i) => {
    const btn = document.getElementById(id);
    btn.disabled = true;
    btn.classList.toggle('correct', i === correctIndex);
    btn.classList.toggle('wrong', i !== correctIndex);
  });

  updateScores(newScores);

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
  document.getElementById('result-scores').innerHTML = newScores
    .map(p => `<div class="score-row"><span>${p.name}</span><span>${p.score}</span></div>`)
    .join('');
  document.getElementById('result-next').textContent =
    round < 10 ? 'Next round starting…' : 'Game ending…';

  show('screen-result');
});

socket.on('game-over', ({ winner, scores: finalScores }) => {
  clearTimer();
  const isMe = winner === myName;
  const tied = winner === null;

  document.getElementById('gameover-title').textContent =
    tied ? "It's a Tie!" : (isMe ? 'You Win!' : `${winner} Wins!`);

  document.getElementById('gameover-scores').innerHTML = finalScores
    .map(p => `<div class="final-row ${p.name === winner ? 'winner-row' : ''}">
      <span>${p.name}</span><span>${p.score} pts</span>
    </div>`).join('');

  show('screen-gameover');
});

socket.on('opponent-left', () => {
  clearTimer();
  document.getElementById('gameover-title').textContent = 'Opponent Disconnected';
  document.getElementById('gameover-scores').innerHTML = '<p>Your opponent left the game. You win by default.</p>';
  show('screen-gameover');
});

// ── Answer buttons ────────────────────────────────────────────────────────────
document.querySelectorAll('.option-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    if (!canAnswer) return;
    const chosenIndex = parseInt(btn.dataset.index);
    canAnswer = false;
    socket.emit('answer', { chosenIndex });

    ['btn-0', 'btn-1'].forEach(id => {
      document.getElementById(id).disabled = true;
    });

    const fb = document.getElementById('game-feedback');
    fb.textContent = stealMode ? 'Steal attempt sent!' : 'Answer locked in!';
    fb.classList.remove('hidden');
  });
});

// ── Play again ────────────────────────────────────────────────────────────────
document.getElementById('btn-play-again').addEventListener('click', () => {
  location.reload();
});

// ── Timer ─────────────────────────────────────────────────────────────────────
function startTimer(ms) {
  const bar = document.getElementById('timer-bar');
  bar.style.transition = 'none';
  bar.style.width = '100%';
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      bar.style.transition = `width ${ms}ms linear`;
      bar.style.width = '0%';
    });
  });
}

function clearTimer() {
  const bar = document.getElementById('timer-bar');
  bar.style.transition = 'none';
  bar.style.width = '100%';
}

// ── Score update ──────────────────────────────────────────────────────────────
function updateScores(newScores) {
  scores = newScores.map(p => p.score);
  document.getElementById('hud-your-score').textContent = scores[0] ?? 0;
  document.getElementById('hud-opp-score').textContent = scores[1] ?? 0;
}

const socket = io();

// Cycling cat spinner
const CAT_EMOJIS = ['😸','😹','😺','😻','😼','😽','🙀','😿','😾','🐱','🐈','🐈‍⬛'];
let catIndex = 0;
setInterval(() => {
  const el = document.querySelector('.spinner');
  if (el) el.textContent = CAT_EMOJIS[catIndex++ % CAT_EMOJIS.length];
}, 350);

let myName = '';
let oppName = '';
let canAnswer = false;
let stealMode = false;
let countdownInterval = null;
let readyLockInterval = null;
let pendingQuestion = null;

const READY_LOCK_SECS = 5;

// Screens
function show(id) {
  document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
  document.getElementById(id).classList.add('active');
}

// Join form
document.getElementById('join-form').addEventListener('submit', e => {
  e.preventDefault();
  const code = document.getElementById('input-code').value.trim().toUpperCase();
  const name = document.getElementById('input-name').value.trim();
  if (!code || !name) return;
  myName = name;
  socket.emit('join', { code, name });
  e.submitter.disabled = true;
});

// Socket events
socket.on('join-error', msg => {
  const el = document.getElementById('join-error');
  el.textContent = msg;
  el.classList.remove('hidden');
  document.querySelector('#join-form button[type="submit"]').disabled = false;
});

socket.on('queued', ({ position, countdown }) => {
  show('screen-queue');
  document.getElementById('queue-status').textContent =
    `You're #${position} in the queue.`;
  startLobbyCountdown(countdown);
});

socket.on('queue-update', ({ waiting, countdown }) => {
  document.getElementById('queue-status').textContent =
    `${waiting} player${waiting !== 1 ? 's' : ''} in the queue.`;
  if (countdown > 0) startLobbyCountdown(countdown);
});

socket.on('offer-cpu', () => {
  clearLobbyCountdown();
  show('screen-offer-cpu');
});

socket.on('matched', ({ opponent }) => {
  clearLobbyCountdown();
  oppName = opponent;
  document.getElementById('hud-your-name').textContent = myName;
  document.getElementById('hud-opp-name').textContent = oppName;
  updateScores([{ score: 0 }, { score: 0 }]);
  pendingQuestion = null;
  show('screen-instructions');
});

socket.on('force-reset', () => location.reload());

// Instructions dismiss
document.getElementById('btn-instructions-ok').addEventListener('click', () => {
  if (pendingQuestion) {
    showQuestion(pendingQuestion);
    pendingQuestion = null;
  } else {
    show('screen-queue');
    document.getElementById('queue-status').textContent = 'Round starting...';
  }
});

// Question display
function showQuestion({ round, prompt }) {
  canAnswer = false;
  stealMode = false;

  document.getElementById('hud-round').textContent = `Round ${round} / 10`;
  document.getElementById('question-text').textContent = prompt;
  document.getElementById('phase-label').classList.add('hidden');
  document.getElementById('game-feedback').classList.add('hidden');

  document.getElementById('options').classList.add('hidden');
  document.getElementById('ready-area').classList.remove('hidden');
  document.getElementById('ready-status').classList.add('hidden');
  startReadyLock();

  ['btn-0', 'btn-1'].forEach(id => {
    const btn = document.getElementById(id);
    btn.disabled = false;
    btn.className = 'option-btn';
  });

  clearTimer();
  show('screen-game');
}

socket.on('question-prompt', data => {
  if (document.getElementById('screen-instructions').classList.contains('active')) {
    pendingQuestion = data;
    return;
  }
  showQuestion(data);
});

socket.on('player-readied', ({ playerIndex }) => {
  const isMe = (playerIndex === 0 && myName === document.getElementById('hud-your-name').textContent)
    || (playerIndex === 1 && oppName === document.getElementById('hud-opp-name').textContent);

  if (!isMe) {
    const status = document.getElementById('ready-status');
    status.textContent = `${oppName} is ready!`;
    status.classList.remove('hidden');
  }
});

socket.on('options-reveal', ({ options, timeLimit }) => {
  canAnswer = true;

  document.getElementById('ready-area').classList.add('hidden');
  document.getElementById('options').classList.remove('hidden');

  document.getElementById('btn-0').textContent = options[0];
  document.getElementById('btn-1').textContent = options[1];

  startTimer(timeLimit);
});

socket.on('steal-chance', ({ missedBy, stealPlayer, timeLimit }) => {
  stealMode = true;
  const iAmStealer = stealPlayer === myName;
  canAnswer = iAmStealer;

  const label = document.getElementById('phase-label');
  label.textContent = iAmStealer
    ? `${missedBy} missed - YOUR CHANCE TO STEAL!`
    : `${missedBy} missed - ${stealPlayer} can steal...`;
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

  showOverlay(winner === myName ? 'correct' : 'wrong');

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
    round < 10 ? 'Next round starting...' : 'Game ending...';

  show('screen-result');
});

socket.on('game-over', ({ winner, scores }) => {
  clearTimer();
  const tied = winner === null;
  const isMe = winner === myName;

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

// Ready button
document.getElementById('btn-ready').addEventListener('click', () => {
  const btn = document.getElementById('btn-ready');
  btn.disabled = true;
  btn.textContent = 'Waiting for opponent...';
  socket.emit('player-ready');
});

// Answer buttons
document.querySelectorAll('.option-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    if (!canAnswer) return;
    canAnswer = false;
    socket.emit('answer', { chosenIndex: parseInt(btn.dataset.index) });
    ['btn-0', 'btn-1'].forEach(id => { document.getElementById(id).disabled = true; });
    const fb = document.getElementById('game-feedback');
    fb.textContent = stealMode ? 'Steal attempt sent!' : 'Answer locked in!';
    fb.classList.remove('hidden');
  });
});

// CPU offer buttons
document.getElementById('btn-choose-cpu').addEventListener('click', () => {
  socket.emit('choose-cpu');
});
document.getElementById('btn-choose-wait').addEventListener('click', () => {
  socket.emit('choose-wait');
  show('screen-queue');
  document.getElementById('queue-status').textContent = 'Still looking for an opponent...';
  document.getElementById('lobby-countdown-wrap').classList.add('hidden');
});

// Play again
document.getElementById('btn-play-again').addEventListener('click', () => location.reload());

// Ready lock countdown
function startReadyLock() {
  clearInterval(readyLockInterval);
  const btn = document.getElementById('btn-ready');
  btn.disabled = true;
  let secs = READY_LOCK_SECS;
  btn.textContent = `Read first... (${secs})`;
  readyLockInterval = setInterval(() => {
    secs--;
    if (secs <= 0) {
      clearInterval(readyLockInterval);
      btn.textContent = "I'm Ready";
      btn.disabled = false;
    } else {
      btn.textContent = `Read first... (${secs})`;
    }
  }, 1000);
}

// Lobby countdown
function startLobbyCountdown(remainingMs) {
  if (remainingMs <= 0) {
    document.getElementById('lobby-countdown-wrap').classList.add('hidden');
    return;
  }
  clearLobbyCountdown();

  const el = document.getElementById('lobby-countdown');
  const wrap = document.getElementById('lobby-countdown-wrap');
  wrap.classList.remove('hidden');

  let seconds = Math.ceil(remainingMs / 1000);
  el.textContent = seconds;

  countdownInterval = setInterval(() => {
    seconds--;
    if (seconds <= 0) {
      clearLobbyCountdown();
      wrap.classList.add('hidden');
      document.getElementById('queue-status').textContent = 'Matchmaking in progress...';
    } else {
      el.textContent = seconds;
    }
  }, 1000);
}

function clearLobbyCountdown() {
  clearInterval(countdownInterval);
  countdownInterval = null;
}

// Timer bar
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

// Scores
function updateScores(scores) {
  document.getElementById('hud-your-score').textContent = scores[0]?.score ?? 0;
  document.getElementById('hud-opp-score').textContent = scores[1]?.score ?? 0;
}

// Feedback overlay
function showOverlay(type) {
  const el = document.getElementById('feedback-overlay');
  const isCorrect = type === 'correct';
  const char = isCorrect ? '\u{1F63A}' : 'X';
  // Calculate enough characters to tile the full viewport at ~3rem (~48px) per char.
  const cols = Math.ceil(window.innerWidth  / 44) + 2;
  const rows = Math.ceil(window.innerHeight / 52) + 2;
  el.textContent = char.repeat(cols * rows);
  el.className = 'show ' + (isCorrect ? 'correct-overlay' : 'wrong-overlay');
  setTimeout(() => {
    el.classList.remove('show');
    setTimeout(() => { el.className = ''; el.textContent = ''; }, 300);
  }, 1400);
}

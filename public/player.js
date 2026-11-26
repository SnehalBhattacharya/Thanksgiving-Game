// Phone screen for players.
const socket = io();
const $ = (id) => document.getElementById(id);

// Add ?test to the URL to make each browser tab its own player (handy for testing on one laptop).
const store = new URLSearchParams(location.search).has('test') ? sessionStorage : localStorage;
const ID_KEY = 'norepeats:playerId';
const NAME_KEY = 'norepeats:name';

let state = null;
let clockOffset = 0;
let selectedTeam = null;
let helloPending = false;
let kicked = false;
let currentRoundKey = null;
let timerRaf = null;

function read(key) { try { return store.getItem(key); } catch { return null; } }
function write(key, value) {
  try { value ? store.setItem(key, value) : store.removeItem(key); } catch { /* private mode */ }
}

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

// ---------- Connection ----------
socket.on('connect', () => {
  $('offline').hidden = true;
  const id = read(ID_KEY);
  if (!id) return render();
  helloPending = true;
  socket.emit('player:hello', { playerId: id }, (res) => {
    helloPending = false;
    if (!res || !res.ok) write(ID_KEY, null);
    render();
  });
});
socket.on('disconnect', () => { $('offline').hidden = false; });
socket.on('player:state', (s) => {
  state = s;
  clockOffset = s.serverNow - Date.now();
  render();
});
socket.on('player:kicked', () => {
  write(ID_KEY, null);
  kicked = true;
  render();
});

// ---------- Rendering ----------
function show(id) {
  document.querySelectorAll('.screen').forEach((s) => { s.hidden = s.id !== id; });
}

function render() {
  if (!state || helloPending) return show('s-loading');
  const me = state.me;
  if (me) {
    document.body.dataset.team = me.team;
  } else {
    delete document.body.dataset.team;
  }
  if (state.phase !== 'question') {
    cancelAnimationFrame(timerRaf);
    document.body.classList.remove('hurry');
  }
  if (!me && kicked) return show('s-kicked');
  if (!me) { renderJoin(); return show('s-join'); }

  if (state.phase === 'lobby') { renderLobby(); return show('s-lobby'); }
  if (state.phase === 'question') { renderQuestion(); return show('s-question'); }
  if (state.phase === 'grading') { renderGrading(); return show('s-grading'); }
  if (state.phase === 'results') { renderResults(); return show('s-results'); }
  if (state.phase === 'final') { renderFinal(); return show('s-final'); }
}

function countOn(team) {
  return state.players.filter((p) => p.team === team).length;
}

// Join screen
function renderJoin() {
  if (!$('name').value) $('name').value = read(NAME_KEY) || '';
  const wrap = $('team-pick');
  wrap.replaceChildren();
  for (const t of Object.values(state.teams)) {
    const count = countOn(t.id);
    const full = count >= state.maxPerTeam;
    if (full && selectedTeam === t.id) selectedTeam = null;
    const b = el('button', 'team-option');
    b.type = 'button';
    b.dataset.team = t.id;
    b.disabled = full;
    b.setAttribute('aria-pressed', String(selectedTeam === t.id));
    b.append(
      el('span', 'team-option-name', t.name),
      el('span', 'team-option-count', full ? 'Full' : `${count} of ${state.maxPerTeam} joined`)
    );
    b.addEventListener('click', () => { selectedTeam = t.id; renderJoin(); });
    wrap.append(b);
  }
  updateJoinBtn();
}

function updateJoinBtn() {
  $('join-btn').disabled = !($('name').value.trim() && selectedTeam);
}
$('name').addEventListener('input', updateJoinBtn);
$('name').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('name').blur(); });

$('join-btn').addEventListener('click', () => {
  const name = $('name').value.trim();
  $('join-error').textContent = '';
  $('join-btn').disabled = true;
  socket.emit('player:join', { name, team: selectedTeam }, (res) => {
    if (res && res.ok) {
      write(ID_KEY, res.playerId);
      write(NAME_KEY, name);
      kicked = false;
    } else {
      $('join-error').textContent = (res && res.error) || 'Could not join. Try again.';
      updateJoinBtn();
    }
  });
});

$('rejoin-btn').addEventListener('click', () => { kicked = false; render(); });

// Waiting room
function renderLobby() {
  const me = state.me;
  const myTeam = state.teams[me.team];
  const otherId = me.team === 'a' ? 'b' : 'a';
  const other = state.teams[otherId];

  $('lobby-badge').textContent = `Team ${myTeam.name}`;
  $('lobby-hello').textContent = `You’re in, ${me.name}.`;

  const roster = $('lobby-roster');
  roster.replaceChildren();
  const mates = state.players.filter((p) => p.team === me.team);
  roster.append(el('p', 'roster-title', `${myTeam.name}: ${mates.length} of ${state.maxPerTeam}`));
  const ul = el('ul');
  for (const p of mates) {
    const li = el('li', '', p.id === me.id ? `${p.name} (you)` : p.name);
    if (p.id === me.id) li.classList.add('me');
    if (!p.connected) li.classList.add('offline');
    ul.append(li);
  }
  roster.append(ul);
  const otherCount = countOn(otherId);
  roster.append(el('p', 'roster-other', `${other.name}: ${otherCount} of ${state.maxPerTeam} joined`));

  const sw = $('switch-btn');
  sw.textContent = `Switch to ${other.name}`;
  sw.disabled = otherCount >= state.maxPerTeam;
}

$('switch-btn').addEventListener('click', () => socket.emit('player:switchTeam'));
$('leave-btn').addEventListener('click', () => {
  if (!confirm('Leave the game?')) return;
  socket.emit('player:leave');
  write(ID_KEY, null);
});

// Question
function renderQuestion() {
  const key = `${state.practice}|${state.roundNum}|${state.question}`;
  if (key !== currentRoundKey) {
    currentRoundKey = key;
    $('answer').value = state.myAnswer || '';
    $('answer').disabled = false;
    $('submit-btn').disabled = false;
    $('submit-btn').textContent = 'Lock in answer';
    $('answer-error').textContent = '';
    setTimeout(() => $('answer').focus(), 60);
  }
  $('q-round').textContent = state.practice ? 'Practice round' : `Round ${state.roundNum}`;
  $('q-text').textContent = state.question;

  const submitted = !!state.mySubmitted;
  $('answer-form').hidden = submitted;
  $('locked').hidden = !submitted;
  if (submitted) $('locked-answer').textContent = state.myAnswer;

  startTimer();
}

function startTimer() {
  cancelAnimationFrame(timerRaf);
  const total = state.roundSeconds * 1000;
  const tick = () => {
    if (!state || state.phase !== 'question') return;
    const left = Math.max(0, state.endsAt - (Date.now() + clockOffset));
    $('q-timer').textContent = String(Math.ceil(left / 1000));
    $('q-bar').style.transform = `scaleX(${left / total})`;
    document.body.classList.toggle('hurry', left > 0 && left <= 5000);
    if (left <= 0) return onTimeUp();
    timerRaf = requestAnimationFrame(tick);
  };
  tick();
}

function onTimeUp() {
  document.body.classList.remove('hurry');
  $('answer').disabled = true;
  $('submit-btn').disabled = true;
  $('submit-btn').textContent = 'Time’s up';
}

function submitAnswer() {
  const text = $('answer').value.trim();
  if (!text) { $('answer-error').textContent = 'Type an answer first.'; return; }
  $('answer-error').textContent = '';
  socket.emit('player:submit', { text }, (res) => {
    if (res && !res.ok) $('answer-error').textContent = res.error;
  });
}

$('answer-form').addEventListener('submit', (e) => {
  e.preventDefault();
  submitAnswer();
  $('answer').blur();
});

$('answer').addEventListener('input', () => { $('answer-error').textContent = ''; });

// Grading
function renderGrading() {
  $('g-answer').textContent = state.myAnswer || 'No answer this round';
}

// Scores
function scoreBlock(teamId, num, won) {
  const d = el('div', won ? 'score won' : 'score');
  d.dataset.team = teamId;
  d.append(el('div', 'score-num', String(num)), el('div', 'score-name', state.teams[teamId].name));
  return d;
}

function setHeadline(node, text, teamId) {
  node.textContent = text;
  if (teamId) node.dataset.team = teamId;
  else delete node.dataset.team;
}

const CREDIT_TEXT = {
  unique: 'Unique, it counted',
  repeat: 'Repeat, someone on your team had it too',
  wrong: 'Marked wrong',
  none: 'You didn’t lock in an answer',
};

function renderResults() {
  const r = state.lastResult;
  if (!r) return;
  const t = state.teams;
  if (r.practice) {
    $('r-round').textContent = 'Practice round, doesn’t count';
    setHeadline($('r-headline'), 'Practice done', null);
  } else {
    $('r-round').textContent = `Round ${r.roundNum}`;
    if (r.winner === 'tie') setHeadline($('r-headline'), 'It’s a tie', null);
    else setHeadline($('r-headline'), `${t[r.winner].name} win the round`, r.winner);
  }
  $('r-score').replaceChildren(scoreBlock('a', r.a, r.winner === 'a'), scoreBlock('b', r.b, r.winner === 'b'));

  $('r-answer').textContent = state.myAnswer || 'No answer';
  const credit = state.myCredit || 'none';
  $('r-credit').textContent = CREDIT_TEXT[credit] || '';
  $('r-credit').dataset.credit = credit;

  const streak = state.myStats ? state.myStats.streak : 0;
  $('r-streak').hidden = r.practice || streak < 2;
  $('r-streak').textContent = `You’re on a streak: ${streak} unique answers in a row`;

  $('r-total').textContent = r.practice
    ? 'Scores start with round 1.'
    : `Rounds won so far: ${t.a.name} ${state.scores.a.rounds}, ${t.b.name} ${state.scores.b.rounds}`;
}

function overallWinner(s) {
  if (s.a.rounds !== s.b.rounds) return s.a.rounds > s.b.rounds ? 'a' : 'b';
  if (s.a.points !== s.b.points) return s.a.points > s.b.points ? 'a' : 'b';
  return 'tie';
}

function renderFinal() {
  const s = state.scores;
  const t = state.teams;
  const w = overallWinner(s);
  if (w === 'tie') setHeadline($('f-headline'), 'It’s a tie game', null);
  else setHeadline($('f-headline'), `${t[w].name} win the game`, w);
  $('f-score').replaceChildren(scoreBlock('a', s.a.rounds, w === 'a'), scoreBlock('b', s.b.rounds, w === 'b'));
  $('f-points').textContent = `Rounds won above. Unique answers across the game: ${t.a.name} ${s.a.points}, ${t.b.name} ${s.b.points}.`;
  const m = state.myStats || { unique: 0, best: 0 };
  $('f-mine').textContent = `${m.unique} unique ${m.unique === 1 ? 'answer' : 'answers'}`;
  $('f-streak').textContent = m.best >= 2 ? `Best streak: ${m.best} in a row` : '';
}

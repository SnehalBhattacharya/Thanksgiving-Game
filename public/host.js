// Host screen: runs on the laptop that's mirrored to the TV.
const socket = io();
const $ = (id) => document.getElementById(id);
const KEY_STORE = 'norepeats:hostKey';
const RING = 2 * Math.PI * 54;

let state = null;
let clockOffset = 0;
let raf = null;
let expanded = new Set();
let boardRoundKey = null;
let qrMade = false;

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}
function savedKey() { try { return sessionStorage.getItem(KEY_STORE); } catch { return null; } }
function saveKey(k) { try { k ? sessionStorage.setItem(KEY_STORE, k) : sessionStorage.removeItem(KEY_STORE); } catch { /* ignore */ } }

// ---------- Sign in ----------
function auth(key, fromForm) {
  socket.emit('host:auth', { key }, (res) => {
    if (res && res.ok) {
      saveKey(key);
      $('auth').hidden = true;
      $('stage').hidden = false;
    } else {
      saveKey(null);
      $('auth').hidden = false;
      $('stage').hidden = true;
      if (fromForm) $('auth-error').textContent = 'That key doesn’t match ADMIN_KEY on the server.';
    }
  });
}

$('auth-form').addEventListener('submit', (e) => {
  e.preventDefault();
  $('auth-error').textContent = '';
  auth($('key').value, true);
});

socket.on('connect', () => {
  $('offline').hidden = true;
  const k = savedKey();
  if (k) auth(k, false);
});
socket.on('disconnect', () => { $('offline').hidden = false; });
socket.on('host:state', (s) => {
  state = s;
  clockOffset = s.serverNow - Date.now();
  render();
});

// ---------- Buttons ----------
$('start-btn').addEventListener('click', () => socket.emit('host:start'));
$('next-btn').addEventListener('click', () => socket.emit('host:start'));
$('skip-btn').addEventListener('click', () => socket.emit('host:skip'));
$('end-timer-btn').addEventListener('click', () => socket.emit('host:endTimer'));
$('lock-btn').addEventListener('click', () => socket.emit('host:lock'));
$('regrade-btn').addEventListener('click', () => socket.emit('host:regrade'));
$('end-btn').addEventListener('click', () => {
  if (confirm('End the game and show the final score?')) socket.emit('host:end');
});
$('new-game-btn').addEventListener('click', () => {
  if (confirm('Start a new game? Scores reset and everyone stays on their team.')) socket.emit('host:newGame');
});

// ---------- Rendering ----------
const VIEWS = { lobby: 'v-lobby', question: 'v-question', grading: 'v-grading', results: 'v-results', final: 'v-final' };

function render() {
  if (!state) return;
  for (const id of Object.values(VIEWS)) $(id).hidden = id !== VIEWS[state.phase];
  if (state.phase !== 'question') cancelAnimationFrame(raf);

  $('round-label').textContent = state.phase === 'lobby' ? 'Waiting room' : `Round ${state.roundNum}`;
  renderTally();

  if (state.phase === 'lobby') renderLobby();
  else if (state.phase === 'question') renderQuestion();
  else if (state.phase === 'grading') renderGrading();
  else if (state.phase === 'results') renderResults();
  else if (state.phase === 'final') renderFinal();
}

function renderTally() {
  const tally = $('tally');
  tally.replaceChildren();
  if (state.phase === 'lobby') return;
  tally.append(el('span', 'tally-label', 'Rounds won'));
  for (const t of Object.values(state.teams)) {
    const item = el('span', 'tally-item');
    item.dataset.team = t.id;
    item.append(el('span', 'tally-dot'), el('span', '', t.name), el('span', 'tally-num', String(state.scores[t.id].rounds)));
    tally.append(item);
  }
}

function teamMembers(team) {
  return state.players.filter((p) => p.team === team);
}

// Waiting room
function renderLobby() {
  if (!qrMade && window.QRCode) {
    new QRCode($('qr'), { text: location.origin, width: 320, height: 320, colorDark: '#24122b', colorLight: '#fff3e3' });
    qrMade = true;
  }
  $('join-url').textContent = location.host;

  const wrap = $('lobby-teams');
  wrap.replaceChildren();
  for (const t of Object.values(state.teams)) {
    const members = teamMembers(t.id);
    const panel = el('div', 'team-panel');
    panel.dataset.team = t.id;
    const head = el('div', 'team-panel-head');
    head.append(el('h2', 'team-panel-name', t.name), el('span', 'team-panel-count', `${members.length} of ${state.maxPerTeam}`));
    panel.append(head);
    if (!members.length) {
      panel.append(el('p', 'empty', 'No one yet. Scan the code to join.'));
    } else {
      const ul = el('ul', 'chips');
      for (const p of members) {
        const li = el('li', p.connected ? 'chip' : 'chip offline');
        li.append(el('span', '', p.name));
        const x = el('button', 'chip-x', '✕');
        x.type = 'button';
        x.title = `Remove ${p.name}`;
        x.setAttribute('aria-label', `Remove ${p.name}`);
        x.addEventListener('click', () => {
          if (confirm(`Remove ${p.name} from the game?`)) socket.emit('host:kick', { playerId: p.id });
        });
        li.append(x);
        ul.append(li);
      }
      panel.append(ul);
    }
    wrap.append(panel);
  }
  $('start-btn').disabled = state.players.length === 0;
}

// Question
function renderQuestion() {
  $('big-question').textContent = state.question;

  const prog = $('progress');
  prog.replaceChildren();
  for (const t of Object.values(state.teams)) {
    const people = (state.progress || []).filter((p) => p.team === t.id);
    const done = people.filter((p) => p.submitted).length;
    const box = el('div', 'progress-team');
    box.dataset.team = t.id;
    box.append(el('h2', '', `${t.name}: ${done} of ${people.length} locked in`));
    const ul = el('ul', 'chips');
    for (const p of people) {
      const li = el('li', p.submitted ? 'chip pchip done' : 'chip pchip', p.name);
      if (!p.connected) li.classList.add('offline');
      ul.append(li);
    }
    box.append(ul);
    prog.append(box);
  }
  startCountdown();
}

function startCountdown() {
  cancelAnimationFrame(raf);
  const total = state.roundSeconds * 1000;
  const step = () => {
    if (!state || state.phase !== 'question') return;
    const left = Math.max(0, state.endsAt - (Date.now() + clockOffset));
    $('count-num').textContent = String(Math.ceil(left / 1000));
    $('ring').style.strokeDashoffset = String(RING * (1 - left / total));
    $('countdown').classList.toggle('hurry', left <= 5000);
    if (left > 0) raf = requestAnimationFrame(step);
  };
  step();
}

// Grading
function renderGrading() {
  const key = `${state.roundNum}|${state.question}`;
  if (key !== boardRoundKey) {
    boardRoundKey = key;
    expanded = new Set();
  }
  $('grading-q').textContent = state.question;

  const board = $('board');
  board.replaceChildren();
  for (const t of Object.values(state.teams)) {
    const groups = (state.groups || []).filter((g) => g.team === t.id);
    const answered = groups.reduce((n, g) => n + g.players.length, 0);
    const col = el('div', 'col');
    col.dataset.team = t.id;

    const head = el('div', 'col-head');
    head.append(el('h2', 'col-name', t.name), el('span', 'col-meta', `${answered} answered`));

    const cards = el('div', 'cards');
    if (!groups.length) cards.append(el('p', 'empty', 'No answers from this team.'));
    for (const g of groups) cards.append(answerCard(g));

    col.append(head, cards);
    const missing = (state.noAnswer && state.noAnswer[t.id]) || [];
    if (missing.length) col.append(el('p', 'no-answer', `No answer: ${missing.join(', ')}`));

    const n = state.tallies ? state.tallies[t.id] : 0;
    const total = el('div', 'col-total');
    total.append(el('span', 'col-total-num', String(n)), el('span', 'col-total-label', n === 1 ? 'unique answer' : 'unique answers'));
    col.append(total);
    board.append(col);
  }
}

function answerCard(g) {
  const card = el('div', g.struck ? 'card struck' : 'card');
  const row = el('div', 'card-row');

  const main = el('button', 'card-main');
  main.type = 'button';
  main.setAttribute('aria-expanded', String(expanded.has(g.id)));
  main.title = 'Show who wrote this';
  main.append(el('span', 'card-text', g.text));
  if (g.players.length > 1) main.append(el('span', 'card-count', `×${g.players.length}`));
  main.addEventListener('click', () => {
    if (expanded.has(g.id)) expanded.delete(g.id);
    else expanded.add(g.id);
    renderGrading();
  });

  const strike = el('button', 'card-strike', '✕');
  strike.type = 'button';
  strike.title = g.struck ? 'Count this answer again' : 'Cross out';
  strike.setAttribute('aria-label', g.struck ? `Count ${g.text} again` : `Cross out ${g.text}`);
  strike.addEventListener('click', () => socket.emit('host:toggleStrike', { groupId: g.id }));

  row.append(main, strike);
  card.append(row);
  if (expanded.has(g.id)) card.append(el('p', 'card-who', g.players.join(', ')));
  return card;
}

// Results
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

function renderResults() {
  const r = state.lastResult;
  if (!r) return;
  $('res-round').textContent = `Round ${r.roundNum}: ${r.question}`;
  if (r.winner === 'tie') setHeadline($('res-headline'), 'It’s a tie', null);
  else setHeadline($('res-headline'), `${state.teams[r.winner].name} win the round`, r.winner);
  $('res-score').replaceChildren(scoreBlock('a', r.a, r.winner === 'a'), scoreBlock('b', r.b, r.winner === 'b'));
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
  if (w === 'tie') setHeadline($('final-headline'), 'It’s a tie game', null);
  else setHeadline($('final-headline'), `${t[w].name} win the game`, w);
  $('final-score').replaceChildren(scoreBlock('a', s.a.rounds, w === 'a'), scoreBlock('b', s.b.rounds, w === 'b'));
  $('final-points').textContent = `Unique answers across the game: ${t.a.name} ${s.a.points}, ${t.b.name} ${s.b.points}`;
}

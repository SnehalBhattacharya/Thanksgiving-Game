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
const qrMade = {};

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}
function button(cls, text, onClick) {
  const b = el('button', cls, text);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}
function savedKey() { try { return sessionStorage.getItem(KEY_STORE); } catch { return null; } }
function saveKey(k) { try { k ? sessionStorage.setItem(KEY_STORE, k) : sessionStorage.removeItem(KEY_STORE); } catch { /* ignore */ } }
function plural(n, one, many) { return `${n} ${n === 1 ? one : many}`; }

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
$('practice-btn').addEventListener('click', () => socket.emit('host:practice'));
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

// Players and join code overlay
function openOverlay() {
  $('overlay').hidden = false;
  renderOverlay();
  $('overlay-close').focus();
}
function closeOverlay() { $('overlay').hidden = true; }
$('players-btn').addEventListener('click', openOverlay);
$('overlay-close').addEventListener('click', closeOverlay);
$('overlay').addEventListener('click', (e) => { if (e.target === $('overlay')) closeOverlay(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeOverlay(); });

// ---------- Rendering ----------
const VIEWS = { lobby: 'v-lobby', question: 'v-question', grading: 'v-grading', results: 'v-results', final: 'v-final' };

function render() {
  if (!state) return;
  for (const id of Object.values(VIEWS)) $(id).hidden = id !== VIEWS[state.phase];
  if (state.phase !== 'question') cancelAnimationFrame(raf);

  let label = `Round ${state.roundNum}`;
  if (state.phase === 'lobby') label = 'Waiting room';
  else if (state.phase === 'final') label = `Game over after ${plural(state.roundNum, 'round', 'rounds')}`;
  else if (state.practice) label = 'Practice round';
  $('round-label').textContent = label;
  $('players-btn').hidden = state.phase === 'lobby';
  renderTally();

  if (state.phase === 'lobby') renderLobby();
  else if (state.phase === 'question') renderQuestion();
  else if (state.phase === 'grading') renderGrading();
  else if (state.phase === 'results') renderResults();
  else if (state.phase === 'final') renderFinal();

  if (!$('overlay').hidden) renderOverlay();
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

function makeQR(containerId) {
  if (qrMade[containerId] || !window.QRCode) return;
  new QRCode($(containerId), { text: location.origin, width: 320, height: 320, colorDark: '#24122b', colorLight: '#fff3e3' });
  qrMade[containerId] = true;
}

// Team rosters with online status and a remove button. Used in the waiting room and the overlay.
function renderTeamPanels(container) {
  container.replaceChildren();
  for (const t of Object.values(state.teams)) {
    const members = state.players.filter((p) => p.team === t.id);
    const online = members.filter((p) => p.connected).length;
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
        if (!p.connected) li.append(el('span', 'chip-status', 'offline'));
        const x = button('chip-x', '✕', () => {
          if (confirm(`Remove ${p.name} from the game?`)) socket.emit('host:kick', { playerId: p.id });
        });
        x.title = `Remove ${p.name}`;
        x.setAttribute('aria-label', `Remove ${p.name}`);
        li.append(x);
        ul.append(li);
      }
      panel.append(ul);
      if (online < members.length) panel.append(el('p', 'panel-note', `${online} of ${members.length} connected`));
    }
    container.append(panel);
  }
}

// Waiting room
function renderLobby() {
  makeQR('qr');
  $('join-url').textContent = location.host;
  renderTeamPanels($('lobby-teams'));
  const none = state.players.length === 0;
  $('start-btn').disabled = none;
  $('practice-btn').disabled = none;
}

function renderOverlay() {
  makeQR('qr-overlay');
  $('join-url-overlay').textContent = location.host;
  renderTeamPanels($('overlay-teams'));
}

// Question
function renderQuestion() {
  $('q-practice').hidden = !state.practice;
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
  const key = `${state.practice}|${state.roundNum}|${state.question}`;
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

const MARK_LABEL = { repeat: 'Repeat', wrong: 'Wrong' };

function answerCard(g) {
  const card = el('div', g.mark ? `card marked mark-${g.mark}` : 'card');

  const main = button('card-main', null, () => {
    if (expanded.has(g.id)) expanded.delete(g.id);
    else expanded.add(g.id);
    renderGrading();
  });
  main.setAttribute('aria-expanded', String(expanded.has(g.id)));
  main.title = 'Show who wrote this';
  main.append(el('span', 'card-text', g.text));
  if (g.players.length > 1) main.append(el('span', 'card-count', `×${g.players.length}`));

  const actions = el('div', 'card-actions');
  if (g.mark) {
    actions.append(
      el('span', 'card-mark', MARK_LABEL[g.mark]),
      button('card-btn card-undo', 'Undo', () => socket.emit('host:mark', { groupId: g.id, mark: null }))
    );
  } else {
    actions.append(
      button('card-btn', 'Repeat', () => socket.emit('host:mark', { groupId: g.id, mark: 'repeat' })),
      button('card-btn', 'Wrong', () => socket.emit('host:mark', { groupId: g.id, mark: 'wrong' }))
    );
  }

  const row = el('div', 'card-row');
  row.append(main, actions);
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

function streakLine() {
  const hot = (state.stats || []).filter((s) => s.streak >= 2).sort((x, y) => y.streak - x.streak).slice(0, 4);
  if (!hot.length) return '';
  return 'On a streak: ' + hot.map((s) => `${s.name}, ${s.streak} unique in a row`).join('; ');
}

function renderResults() {
  const r = state.lastResult;
  if (!r) return;
  if (r.practice) {
    $('res-round').textContent = `Practice round: ${r.question}`;
    setHeadline($('res-headline'), 'Practice round done', null);
    $('res-note').textContent = 'This one doesn’t count. Scores start with round 1.';
  } else {
    $('res-round').textContent = `Round ${r.roundNum}: ${r.question}`;
    if (r.winner === 'tie') setHeadline($('res-headline'), 'It’s a tie', null);
    else setHeadline($('res-headline'), `${state.teams[r.winner].name} win the round`, r.winner);
    $('res-note').textContent = streakLine();
  }
  $('res-score').replaceChildren(scoreBlock('a', r.a, r.winner === 'a'), scoreBlock('b', r.b, r.winner === 'b'));
  $('next-btn').textContent = r.practice ? 'Start game' : 'Next question';
  $('end-btn').hidden = !!r.practice;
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

  const stats = state.stats || [];
  const top = stats[0];
  const bestStreak = [...stats].sort((x, y) => y.best - x.best)[0];
  const notes = [];
  if (top && top.unique > 0) notes.push(`Most unique answers: ${top.name} with ${top.unique}`);
  if (bestStreak && bestStreak.best >= 2) notes.push(`Longest streak: ${bestStreak.name}, ${bestStreak.best} in a row`);
  $('final-mvp').textContent = notes.join('. ');

  const cols = $('final-cols');
  cols.replaceChildren();
  for (const team of Object.values(t)) {
    const col = el('div', w === team.id ? 'final-col won' : 'final-col');
    col.dataset.team = team.id;
    const head = el('div', 'final-col-head');
    const big = el('div', 'final-col-num', String(s[team.id].rounds));
    const label = el('div', 'final-col-label');
    label.append(el('strong', '', team.name), el('span', '', `${plural(s[team.id].rounds, 'round', 'rounds')} won, ${plural(s[team.id].points, 'unique answer', 'unique answers')}`));
    head.append(big, label);
    col.append(head);

    const list = el('ol', 'leaders');
    const mine = stats.filter((x) => x.team === team.id);
    if (!mine.length) list.append(el('li', 'empty', 'No scored answers yet.'));
    for (const p of mine) {
      const li = el('li');
      li.append(el('span', 'leader-name', p.name), el('span', 'leader-num', plural(p.unique, 'unique', 'unique')));
      if (p.best >= 2) li.append(el('span', 'leader-streak', `best streak ${p.best}`));
      list.append(li);
    }
    col.append(list);
    cols.append(col);
  }
}

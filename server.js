// No Repeats: a party game where every answer your team doesn't repeat is a point.
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');
const RAW_QUESTIONS = require('./questions');

// ---------- Settings you can change ----------
const PORT = process.env.PORT || 3000;
const ADMIN_KEY = process.env.ADMIN_KEY || 'turkey'; // set ADMIN_KEY on Render
const ROUND_SECONDS = 15; // default time per question
const MAX_PER_TEAM = 8;
const TEAMS = {
  a: { id: 'a', name: 'Guys' },
  b: { id: 'b', name: 'Girls' },
};
// ---------------------------------------------

const GRACE_MS = 1500; // extra time for slow phones to send a last-second lock-in
const QUESTIONS = RAW_QUESTIONS.map((q) => (typeof q === 'string' ? { text: q } : q)).filter((q) => q && q.text);

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, 'public')));
app.get('/host', (req, res) => res.sendFile(path.join(__dirname, 'public', 'host.html')));

// ---------- Game state (lives in memory) ----------
const players = new Map(); // id -> { id, name, team, socketId, connected, joinedAt }
let phase = 'lobby'; // lobby | question | grading | results | final
let round = null;
let roundNum = 0;
let usedQuestions = new Set();
let scores = freshScores();
let lastResult = null;
let history = []; // one entry per scored round, used for player stats
let questionTimer = null;
let autoEndTimer = null;

function freshScores() {
  return { a: { rounds: 0, points: 0 }, b: { rounds: 0, points: 0 } };
}

function teamPlayers(team) {
  return [...players.values()].filter((p) => p.team === team);
}

function cleanText(raw, max) {
  return String(raw || '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

// Turns "The Pumpkin Pies!" and "pumpkin pie" into the same key so exact repeats merge automatically.
function normalize(text) {
  let t = text.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
  t = t.replace(/&/g, ' and ').replace(/[^a-z0-9\s]/g, '').replace(/\s+/g, ' ').trim();
  t = t.replace(/^(the|a|an) /, '');
  if (t.length > 3 && t.endsWith('s') && !t.endsWith('ss')) t = t.slice(0, -1);
  return t || text.toLowerCase();
}

function pickQuestion(excludeText) {
  const all = QUESTIONS.map((q, i) => i).filter((i) => QUESTIONS[i].text !== excludeText);
  let pool = all.filter((i) => !usedQuestions.has(i));
  if (pool.length === 0) {
    usedQuestions = new Set();
    pool = all;
  }
  if (pool.length === 0) return QUESTIONS[0];
  const i = pool[Math.floor(Math.random() * pool.length)];
  usedQuestions.add(i);
  return QUESTIONS[i];
}

// An answer counts unless the host marked it as a repeat or wrong.
function tallies() {
  const t = { a: 0, b: 0 };
  if (round) for (const g of round.groups) if (!g.mark) t[g.team]++;
  return t;
}

// What each player's answer was worth this round.
function roundCredits() {
  const credits = {};
  for (const pid of round.present) credits[pid] = 'none';
  for (const g of round.groups) {
    for (const pid of g.playerIds) {
      if (g.mark === 'wrong') credits[pid] = 'wrong';
      else if (g.mark === 'repeat' || g.playerIds.length > 1) credits[pid] = 'repeat';
      else credits[pid] = 'unique';
    }
  }
  return credits;
}

// Per-player stats from every scored round: unique answers, current streak, best streak.
function computeStats() {
  const per = new Map();
  for (const h of history) {
    for (const [pid, credit] of Object.entries(h.credits)) {
      let s = per.get(pid);
      if (!s) {
        s = { id: pid, name: h.names[pid], team: h.teams[pid], unique: 0, answered: 0, streak: 0, best: 0 };
        per.set(pid, s);
      }
      s.name = h.names[pid];
      s.team = h.teams[pid];
      if (credit !== 'none') s.answered++;
      if (credit === 'unique') {
        s.unique++;
        s.streak++;
        s.best = Math.max(s.best, s.streak);
      } else {
        s.streak = 0;
      }
    }
    for (const s of per.values()) if (!(s.id in h.credits)) s.streak = 0; // missed the round
  }
  return [...per.values()].sort((x, y) => y.unique - x.unique || y.best - x.best || x.name.localeCompare(y.name));
}

// ---------- What each screen gets to see ----------
function playerList() {
  return [...players.values()]
    .sort((x, y) => x.joinedAt - y.joinedAt)
    .map((p) => ({ id: p.id, name: p.name, team: p.team, connected: p.connected }));
}

function baseView() {
  return {
    phase,
    teams: TEAMS,
    maxPerTeam: MAX_PER_TEAM,
    roundSeconds: round ? round.seconds : ROUND_SECONDS,
    practice: !!(round && round.practice),
    players: playerList(),
    scores,
    roundNum,
    question: round ? round.question : null,
    endsAt: round ? round.endsAt : null,
    serverNow: Date.now(),
    lastResult,
  };
}

function hostView() {
  const v = baseView();
  v.stats = computeStats();
  if (round) {
    v.progress = playerList().map((p) => {
      const a = round.answers.get(p.id);
      return { ...p, submitted: !!a };
    });
    if (phase === 'grading' || phase === 'results') {
      v.groups = round.groups.map(({ playerIds, ...g }) => g);
      v.noAnswer = round.noAnswer;
      v.tallies = tallies();
    }
  }
  return v;
}

function playerView(pid) {
  const v = baseView();
  const p = pid ? players.get(pid) : null;
  v.me = p ? { id: p.id, name: p.name, team: p.team } : null;
  if (p && round) {
    const a = round.answers.get(p.id);
    v.myAnswer = a ? a.text : '';
    v.mySubmitted = !!a;
    v.myCredit = round.credits ? round.credits[p.id] || null : null;
  }
  if (p) {
    const mine = computeStats().find((s) => s.id === p.id);
    v.myStats = mine || { unique: 0, answered: 0, streak: 0, best: 0 };
  }
  return v;
}

function broadcast() {
  for (const s of io.sockets.sockets.values()) {
    if (!s.connected) continue;
    if (s.data.isHost) s.emit('host:state', hostView());
    else s.emit('player:state', playerView(s.data.playerId));
  }
}

// ---------- Round flow ----------
function clearTimers() {
  clearTimeout(questionTimer);
  clearTimeout(autoEndTimer);
}

// mode: 'next' (new scored round), 'skip' (swap the current question), 'practice'
function startQuestion(mode) {
  clearTimers();
  const practice = mode === 'practice' || (mode === 'skip' && round && round.practice);
  if (mode === 'next') roundNum++;
  const q = pickQuestion(mode === 'skip' && round ? round.question : null);
  const seconds = Number(q.seconds) > 0 ? Number(q.seconds) : ROUND_SECONDS;
  round = {
    num: practice ? 0 : roundNum,
    practice,
    question: q.text,
    seconds,
    endsAt: Date.now() + seconds * 1000,
    answers: new Map(), // playerId -> { text } (only locked-in answers)
    groups: [],
    noAnswer: { a: [], b: [] },
    present: [],
    credits: null,
  };
  phase = 'question';
  questionTimer = setTimeout(endQuestion, seconds * 1000 + GRACE_MS);
  broadcast();
}

function endQuestion() {
  if (phase !== 'question' || !round) return;
  clearTimers();
  const byKey = new Map();
  round.noAnswer = { a: [], b: [] };
  round.present = [...players.keys()];
  for (const p of players.values()) {
    const ans = round.answers.get(p.id);
    if (!ans) {
      round.noAnswer[p.team].push(p.name);
      continue;
    }
    const key = p.team + ':' + normalize(ans.text);
    if (!byKey.has(key)) {
      byKey.set(key, { id: 'g' + byKey.size, team: p.team, text: ans.text, players: [], playerIds: [], mark: null });
    }
    const g = byKey.get(key);
    g.players.push(p.name);
    g.playerIds.push(p.id);
  }
  round.groups = [...byKey.values()].sort((x, y) => x.text.localeCompare(y.text));
  phase = 'grading';
  broadcast();
}

// Ends the timer early once everyone who's connected has locked in.
function checkAllSubmitted() {
  if (phase !== 'question' || !round) return;
  const active = [...players.values()].filter((p) => p.connected);
  if (active.length && active.every((p) => round.answers.has(p.id))) {
    clearTimeout(autoEndTimer);
    autoEndTimer = setTimeout(endQuestion, 1000);
  }
}

function lockScores() {
  if (phase !== 'grading') return;
  const t = tallies();
  const winner = t.a > t.b ? 'a' : t.b > t.a ? 'b' : 'tie';
  round.credits = roundCredits();
  if (!round.practice) {
    scores.a.points += t.a;
    scores.b.points += t.b;
    if (winner !== 'tie') scores[winner].rounds++;
    const names = {};
    const teams = {};
    for (const pid of Object.keys(round.credits)) {
      const p = players.get(pid);
      if (p) {
        names[pid] = p.name;
        teams[pid] = p.team;
      }
    }
    for (const pid of Object.keys(round.credits)) if (!names[pid]) delete round.credits[pid];
    history.push({ roundNum: round.num, credits: round.credits, names, teams });
  }
  lastResult = { roundNum: round.num, practice: round.practice, question: round.question, a: t.a, b: t.b, winner };
  phase = 'results';
  broadcast();
}

// Undo the last lock so the host can fix grading.
function regrade() {
  if (phase !== 'results' || !lastResult || !round) return;
  if (!lastResult.practice) {
    scores.a.points -= lastResult.a;
    scores.b.points -= lastResult.b;
    if (lastResult.winner !== 'tie') scores[lastResult.winner].rounds--;
    const last = history[history.length - 1];
    if (last && last.roundNum === round.num) history.pop();
  }
  round.credits = null;
  lastResult = null;
  phase = 'grading';
  broadcast();
}

// ---------- Connections ----------
io.on('connection', (socket) => {
  socket.emit('player:state', playerView(null));
  const me = () => players.get(socket.data.playerId);
  const reply = (ack, value) => typeof ack === 'function' && ack(value);

  socket.on('player:hello', (data, ack) => {
    const p = players.get(data && data.playerId);
    if (!p) return reply(ack, { ok: false });
    p.socketId = socket.id;
    p.connected = true;
    socket.data.playerId = p.id;
    reply(ack, { ok: true });
    broadcast();
  });

  socket.on('player:join', (data, ack) => {
    const name = cleanText(data && data.name, 20);
    const team = data && data.team;
    if (!name) return reply(ack, { ok: false, error: 'Type your name first.' });
    if (!TEAMS[team]) return reply(ack, { ok: false, error: 'Pick a team.' });
    const taken = [...players.values()].some((p) => p.name.toLowerCase() === name.toLowerCase());
    if (taken) return reply(ack, { ok: false, error: `Someone already joined as ${name}. Add your last initial.` });
    if (teamPlayers(team).length >= MAX_PER_TEAM) {
      return reply(ack, { ok: false, error: `${TEAMS[team].name} is full. Pick the other team.` });
    }
    const p = { id: crypto.randomUUID(), name, team, socketId: socket.id, connected: true, joinedAt: Date.now() };
    players.set(p.id, p);
    socket.data.playerId = p.id;
    reply(ack, { ok: true, playerId: p.id });
    broadcast();
  });

  socket.on('player:switchTeam', () => {
    const p = me();
    if (!p || phase !== 'lobby') return;
    const other = p.team === 'a' ? 'b' : 'a';
    if (teamPlayers(other).length >= MAX_PER_TEAM) return;
    p.team = other;
    broadcast();
  });

  socket.on('player:leave', () => {
    const p = me();
    if (!p) return;
    players.delete(p.id);
    socket.data.playerId = null;
    broadcast();
    checkAllSubmitted();
  });

  // Only locked-in answers count. Half-typed answers are ignored.
  socket.on('player:submit', (data, ack) => {
    const p = me();
    if (!p || phase !== 'question') return reply(ack, { ok: false, error: 'This round is over.' });
    if (Date.now() > round.endsAt + GRACE_MS) return reply(ack, { ok: false, error: 'Time’s up.' });
    if (round.answers.has(p.id)) return reply(ack, { ok: false, error: 'You already locked in.' });
    const text = cleanText(data && data.text, 60);
    if (!text) return reply(ack, { ok: false, error: 'Type an answer first.' });
    round.answers.set(p.id, { text });
    reply(ack, { ok: true });
    broadcast();
    checkAllSubmitted();
  });

  socket.on('disconnect', () => {
    const p = me();
    if (p && p.socketId === socket.id) {
      p.connected = false;
      broadcast();
      checkAllSubmitted();
    }
  });

  // ----- Host controls -----
  socket.on('host:auth', (data, ack) => {
    if (!data || data.key !== ADMIN_KEY) return reply(ack, { ok: false });
    socket.data.isHost = true;
    socket.data.playerId = null;
    reply(ack, { ok: true });
    socket.emit('host:state', hostView());
  });

  const hostOn = (event, fn) =>
    socket.on(event, (data) => {
      if (socket.data.isHost) fn(data || {});
    });

  hostOn('host:start', () => {
    if (phase === 'lobby' || phase === 'results') startQuestion('next');
  });
  hostOn('host:practice', () => {
    if (phase === 'lobby') startQuestion('practice');
  });
  hostOn('host:skip', () => {
    if (phase === 'question') startQuestion('skip');
  });
  hostOn('host:endTimer', () => endQuestion());
  hostOn('host:mark', ({ groupId, mark }) => {
    if (phase !== 'grading' || !round) return;
    const g = round.groups.find((x) => x.id === groupId);
    if (!g) return;
    g.mark = mark === 'repeat' || mark === 'wrong' ? mark : null;
    broadcast();
  });
  hostOn('host:lock', () => lockScores());
  hostOn('host:regrade', () => regrade());
  hostOn('host:end', () => {
    if (phase === 'lobby' || phase === 'final') return;
    clearTimers();
    phase = 'final';
    broadcast();
  });
  hostOn('host:newGame', () => {
    clearTimers();
    phase = 'lobby';
    round = null;
    roundNum = 0;
    scores = freshScores();
    lastResult = null;
    history = [];
    broadcast();
  });
  hostOn('host:kick', ({ playerId }) => {
    const p = players.get(playerId);
    if (!p) return;
    players.delete(playerId);
    const s = io.sockets.sockets.get(p.socketId);
    if (s) {
      s.data.playerId = null;
      s.emit('player:kicked');
    }
    broadcast();
    checkAllSubmitted();
  });
});

server.listen(PORT, () => console.log(`Listening on ${PORT}`));

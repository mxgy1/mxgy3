'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA = JSON.parse(fs.readFileSync(path.join(PUBLIC_DIR, 'questions.json'), 'utf8'));
const BOARDS = DATA.boards;
const QMAP = new Map(DATA.questions.map((q) => [q.id, q]));
const QUESTIONS = DATA.questions;

const rooms = new Map();
const ROOM_TTL = 30 * 60 * 1000;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

/* ---------------- utilities ---------------- */

function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function count(obj) {
  return Object.keys(obj || {}).length;
}

// 只统计“真正答完”的题：四选一要有选项，排序要排满
function answeredCount(p) {
  let n = 0;
  for (let i = 0; i < p.qids.length; i += 1) {
    const q = QMAP.get(p.qids[i]);
    const a = p.answers[i];
    if (!q || !a) continue;
    if (q.type === 'rank') {
      if (Array.isArray(a.order) && a.order.length === q.items.length) n += 1;
    } else if (a.choice) {
      n += 1;
    }
  }
  return n;
}

function makeCode() {
  for (let i = 0; i < 100; i++) {
    const code = String(crypto.randomInt(1000, 9999));
    if (!rooms.has(code)) return code;
  }
  return String(crypto.randomInt(100000, 999999));
}

function makeToken() {
  return crypto.randomBytes(16).toString('hex');
}

function other(room, p) {
  return room.players.find((x) => x && x.slot !== p.slot) || null;
}

function touch(room) {
  room.updatedAt = Date.now();
}

function send(ws, payload) {
  if (ws && ws.readyState === 1) {
    ws.send(JSON.stringify(payload));
  }
}

/* ---------------- question drawing ---------------- */

function pickFrom(boards, count, drawn) {
  const order = shuffle(boards.slice());
  const pools = order.map((board) => shuffle(QUESTIONS.filter((q) => q.board === board && !drawn.has(q.id))));
  const total = pools.reduce((n, pool) => n + pool.length, 0);
  if (total < count) return null;
  const picked = [];
  while (picked.length < count) {
    let added = false;
    for (const pool of pools) {
      if (picked.length >= count) break;
      if (pool.length) {
        picked.push(pool.pop());
        added = true;
      }
    }
    if (!added) break;
  }
  return picked.length === count ? picked : null;
}

// 同一房间内不重复抽题；把所选板块抽完一轮后，才清空记录重新开始
function drawQuestions(room, boards, count) {
  let picked = pickFrom(boards, count, room.drawn);
  if (!picked) {
    room.drawn.clear();
    room.cycle = (room.cycle || 0) + 1;
    picked = pickFrom(boards, count, room.drawn) || [];
  }
  for (const q of picked) room.drawn.add(q.id);
  return picked;
}

function targetCount(mode, boards) {
  if (mode === 'simple') return 30;
  return 20 + 10 * boards.length;
}

/* ---------------- scoring ---------------- */

function computeResults(room) {
  const [A, B] = room.players;
  const boardStats = new Map();
  const views = { 0: { mine: [], theirs: [] }, 1: { mine: [], theirs: [] } };
  let correct = 0;
  let total = 0;
  let excluded = 0;

  function addBoard(board, ok) {
    if (!boardStats.has(board)) boardStats.set(board, { board, correct: 0, total: 0 });
    const s = boardStats.get(board);
    s.total += 1;
    if (ok) s.correct += 1;
  }

  function scoreSide(owner, guesser) {
    owner.qids.forEach((qid, index) => {
      const q = QMAP.get(qid);
      const answer = owner.answers[index];
      const guess = guesser.guesses[index];
      if (!answer || !guess) return;

      let isExcluded = false;
      let ok = false;
      if (q.type === 'rank') {
        ok = Array.isArray(answer.order) && answer.order[0] === guess.pick;
      } else {
        isExcluded = answer.choice === 'E' || guess.choice === 'E';
        ok = !isExcluded && answer.choice === guess.choice;
      }

      if (isExcluded) {
        excluded += 1;
      } else {
        total += 1;
        if (ok) correct += 1;
        addBoard(q.board, ok);
      }

      const hidden = Array.isArray(owner.hidden) && owner.hidden.includes(index);
      const entry = {
        index,
        board: q.board,
        sub: q.sub,
        text: q.text,
        type: q.type,
        options: q.options || null,
        items: q.items || null,
        answer: q.type === 'rank' ? answer.order : answer.choice,
        answerText: q.type === 'rank' ? '' : answer.text || '',
        guess: q.type === 'rank' ? guess.pick : guess.choice,
        guessText: q.type === 'rank' ? '' : guess.text || '',
        ok,
        excluded: isExcluded,
        hidden
      };
      // 给 owner 本人看：自己的答案 + 对方猜的
      views[owner.slot].mine.push(entry);
      // 给对方看：对方的答案（可能隐藏）+ 自己猜的
      views[guesser.slot].theirs.push(entry);
    });
  }

  if (A && B) {
    scoreSide(A, B);
    scoreSide(B, A);
  }

  const boards = [...boardStats.values()]
    .map((s) => ({ ...s, rate: s.total ? s.correct / s.total : 0 }))
    .sort((a, b) => BOARDS.indexOf(a.board) - BOARDS.indexOf(b.board));

  const overall = { correct, total, excluded, rate: total ? correct / total : 0 };

  for (const slot of [0, 1]) {
    const v = views[slot];
    const mine = v.mine.map((e) => ({
      owner: 'me',
      board: e.board,
      sub: e.sub,
      text: e.text,
      type: e.type,
      options: e.options,
      items: e.items,
      answer: e.answer,
      answerText: e.answerText,
      guess: e.guess,
      guessText: e.guessText,
      ok: e.ok,
      excluded: e.excluded,
      hidden: false
    }));
    const theirs = v.theirs.map((e) => ({
      owner: 'partner',
      board: e.board,
      sub: e.sub,
      text: e.text,
      type: e.type,
      options: e.options,
      items: e.items,
      answer: e.hidden ? null : e.answer,
      answerText: e.hidden ? '' : e.answerText,
      guess: e.guess,
      guessText: e.guessText,
      ok: e.ok,
      excluded: e.excluded,
      hidden: e.hidden
    }));
    views[slot] = { mine, theirs, overall, boards };
  }

  room.result = views;
}

/* ---------------- state view ---------------- */

function publicQuestion(q) {
  const base = { id: q.id, type: q.type, board: q.board, sub: q.sub, text: q.text };
  if (q.type === 'rank') base.items = q.items;
  else base.options = q.options;
  return base;
}

function viewFor(room, p) {
  const o = other(room, p);
  const state = {
    type: 'state',
    code: room.code,
    phase: room.phase,
    drawnCount: room.drawn.size,
    cycle: room.cycle || 0,
    you: {
      slot: p.slot,
      name: p.name,
      mode: p.mode,
      boards: p.boards || [],
      answered: answeredCount(p),
      guessed: count(p.guesses),
      total: p.qids ? p.qids.length : 0,
      submitted: !!p.mode,
      phase1Done: !!p.phase1Done,
      stashed: !!p.stash,
      visibilityDone: Array.isArray(p.hidden)
    },
    partner: {
      joined: !!o,
      slot: o ? o.slot : null,
      name: o ? o.name : '',
      connected: o ? !!o.connected : false,
      mode: o ? o.mode : null,
      boards: o ? o.boards || [] : [],
      answered: o ? answeredCount(o) : 0,
      guessed: o ? count(o.guesses) : 0,
      total: o && o.qids ? o.qids.length : 0,
      submitted: o ? !!o.mode : false,
      phase1Done: o ? !!o.phase1Done : false,
      stashed: o ? !!o.stash : false,
      visibilityDone: o ? Array.isArray(o.hidden) : false
    },
    rematch: { you: !!p.rematch, partner: !!(o && o.rematch) }
  };

  if (p.mode && p.qids) {
    state.questions = p.qids.map((id) => publicQuestion(QMAP.get(id)));
    state.answers = p.answers;
    state.hidden = p.hidden || [];
  }
  if (o && o.mode && o.qids && (room.phase === 'phase2' || room.phase === 'results')) {
    state.partnerQuestions = o.qids.map((id) => publicQuestion(QMAP.get(id)));
    state.guesses = p.guesses;
  }
  if (room.phase === 'results' && room.result) {
    state.result = room.result[p.slot];
  }
  return state;
}

function broadcast(room) {
  for (const p of room.players) {
    if (p && p.connected && p.ws) send(p.ws, viewFor(room, p));
  }
}

/* ---------------- room lifecycle ---------------- */

function newPlayer(name, slot) {
  return {
    slot,
    token: makeToken(),
    name: String(name || '').slice(0, 16) || '玩家' + (slot + 1),
    connected: true,
    ws: null,
    mode: null,
    boards: [],
    qids: [],
    answers: {},
    guesses: {},
    hidden: null,
    phase1Done: false,
    stash: null,
    rematch: false
  };
}

function resetRoom(room) {
  for (const p of room.players) {
    if (!p) continue;
    p.mode = null;
    p.boards = [];
    p.qids = [];
    p.answers = {};
    p.guesses = {};
    p.hidden = null;
    p.phase1Done = false;
    p.stash = null;
    p.rematch = false;
  }
  room.phase = 'setup';
  room.result = null;
  touch(room);
}

function createRoom(name) {
  const code = makeCode();
  const room = {
    code,
    phase: 'setup',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    players: [newPlayer(name, 0), null],
    result: null,
    drawn: new Set(),
    cycle: 0
  };
  rooms.set(code, room);
  return room;
}

function joinRoom(room, name) {
  const p = newPlayer(name, 1);
  room.players[1] = p;
  room.phase = 'setup';
  touch(room);
  return p;
}

function maybeStart(room) {
  const [A, B] = room.players;
  if (!A || !B) return;
  if (room.phase !== 'setup') return;
  if (!A.mode || !B.mode) return;

  for (const p of [A, B]) {
    const n = targetCount(p.mode, p.boards);
    const qs = drawQuestions(room, p.boards, n);
    p.qids = qs.map((q) => q.id);
    p.answers = {};
    p.guesses = {};
    p.hidden = null;
    p.phase1Done = false;
    p.stash = null;
  }
  room.phase = 'phase1';
  room.result = null;
  A.rematch = false;
  B.rematch = false;
  touch(room);
}

function maybeReveal(room) {
  const [A, B] = room.players;
  if (room.phase !== 'phase1' || !A || !B) return;
  if (!A.phase1Done || !B.phase1Done) return;
  room.phase = 'reveal';
  touch(room);
}

function maybeGuess(room) {
  const [A, B] = room.players;
  if (room.phase !== 'reveal' || !A || !B) return;
  if (!Array.isArray(A.hidden) || !Array.isArray(B.hidden)) return;
  room.phase = 'phase2';
  touch(room);
}

function maybeFinish(room) {
  const [A, B] = room.players;
  if (room.phase !== 'phase2' || !A || !B) return;
  if (count(A.guesses) < B.qids.length) return;
  if (count(B.guesses) < A.qids.length) return;
  computeResults(room);
  room.phase = 'results';
  touch(room);
}

/* ---------------- websocket ---------------- */

const wss = new WebSocketServer({ noServer: true });

function reply(ws, type, message) {
  send(ws, { type, message });
}

function handleMessage(ws, raw) {
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch (e) {
    return reply(ws, 'error', '消息格式错误');
  }
  if (!msg || typeof msg.type !== 'string') return;

  const ctx = ws._ctx || {};

  switch (msg.type) {
    case 'create': {
      if (ctx.room) return;
      const room = createRoom(msg.name);
      const p = room.players[0];
      p.ws = ws;
      ws._ctx = { room, player: p };
      send(ws, { type: 'joined', code: room.code, token: p.token, slot: p.slot });
      broadcast(room);
      break;
    }

    case 'join': {
      if (ctx.room) return;
      const room = rooms.get(String(msg.code || '').trim());
      if (!room) return reply(ws, 'error', '房间不存在或已过期');
      const [A, B] = room.players;
      if (B) return reply(ws, 'error', '房间已满');
      if (!A) return reply(ws, 'error', '房间状态异常');
      const p = joinRoom(room, msg.name);
      p.ws = ws;
      ws._ctx = { room, player: p };
      send(ws, { type: 'joined', code: room.code, token: p.token, slot: p.slot });
      broadcast(room);
      break;
    }

    case 'rejoin': {
      if (ctx.room) return;
      const room = rooms.get(String(msg.code || '').trim());
      if (!room) return reply(ws, 'error', '房间不存在或已过期');
      const p = room.players.find((x) => x && x.token === msg.token);
      if (!p) return reply(ws, 'error', '重连凭证无效');
      // 若已提交换取过快照，重连时以快照恢复，避免掉线丢答案
      if (p.stash && Object.keys(p.answers || {}).length === 0) {
        p.answers = JSON.parse(JSON.stringify(p.stash.answers));
        p.phase1Done = true;
      }
      p.ws = ws;
      p.connected = true;
      ws._ctx = { room, player: p };
      send(ws, { type: 'joined', code: room.code, token: p.token, slot: p.slot });
      broadcast(room);
      break;
    }

    case 'select': {
      const { room, player } = ctx;
      if (!room || !player) return;
      if (room.phase !== 'setup') return;
      if (player.mode) return reply(ws, 'error', '已经提交过选择');
      const mode = msg.mode === 'detail' ? 'detail' : 'simple';
      const boards = Array.isArray(msg.boards)
        ? [...new Set(msg.boards)].filter((b) => BOARDS.includes(b))
        : [];
      if (boards.length < 1 || boards.length > 6) return reply(ws, 'error', '请选择 1–6 个板块');
      player.mode = mode;
      player.boards = boards;
      touch(room);
      maybeStart(room);
      broadcast(room);
      break;
    }

    case 'answer': {
      const { room, player } = ctx;
      if (!room || !player) return;
      if (room.phase !== 'phase1') return;
      if (player.phase1Done) return reply(ws, 'error', '已提交，不能再修改');
      const index = Number(msg.index);
      if (!Number.isInteger(index) || index < 0 || index >= player.qids.length) return;
      const q = QMAP.get(player.qids[index]);
      if (!q) return;
      if (q.type === 'rank') {
        const n = q.items.length;
        const order = Array.isArray(msg.order) ? msg.order.map(Number) : [];
        // 允许未排满的草稿，保证每次点击都能同步到房间
        const valid =
          order.length <= n &&
          new Set(order).size === order.length &&
          order.every((i) => Number.isInteger(i) && i >= 0 && i < n);
        if (!valid) return reply(ws, 'error', '排序数据无效');
        player.answers[index] = { order };
      } else {
        const choice = String(msg.choice || '');
        if (!['A', 'B', 'C', 'D', 'E'].includes(choice)) return reply(ws, 'error', '选项无效');
        const text = choice === 'E' ? String(msg.text || '').slice(0, 20) : '';
        player.answers[index] = { choice, text };
      }
      touch(room);
      broadcast(room);
      break;
    }

    case 'submit': {
      const { room, player } = ctx;
      if (!room || !player) return;
      if (room.phase !== 'phase1') return;
      if (player.phase1Done) return;
      if (answeredCount(player) < player.qids.length) return reply(ws, 'error', '还有题目没答完');
      player.phase1Done = true;
      // 提交换取一份冻结快照，掉线/重连都以它为准
      player.stash = {
        answers: JSON.parse(JSON.stringify(player.answers)),
        at: Date.now()
      };
      touch(room);
      maybeReveal(room);
      broadcast(room);
      break;
    }

    case 'visibility': {
      const { room, player } = ctx;
      if (!room || !player) return;
      if (room.phase !== 'reveal') return;
      const hidden = Array.isArray(msg.hidden)
        ? msg.hidden.map(Number).filter((i) => Number.isInteger(i) && i >= 0 && i < player.qids.length)
        : [];
      player.hidden = [...new Set(hidden)];
      touch(room);
      maybeGuess(room);
      broadcast(room);
      break;
    }

    case 'guess': {
      const { room, player } = ctx;
      if (!room || !player) return;
      if (room.phase !== 'phase2') return;
      const o = other(room, player);
      if (!o) return;
      const index = Number(msg.index);
      if (!Number.isInteger(index) || index < 0 || index >= o.qids.length) return;
      const q = QMAP.get(o.qids[index]);
      if (!q) return;
      if (q.type === 'rank') {
        const pick = Number(msg.pick);
        if (!Number.isInteger(pick) || pick < 0 || pick >= q.items.length) return reply(ws, 'error', '选择无效');
        player.guesses[index] = { pick };
      } else {
        const choice = String(msg.choice || '');
        if (!['A', 'B', 'C', 'D', 'E'].includes(choice)) return reply(ws, 'error', '选项无效');
        const text = choice === 'E' ? String(msg.text || '').slice(0, 20) : '';
        player.guesses[index] = { choice, text };
      }
      touch(room);
      maybeFinish(room);
      broadcast(room);
      break;
    }

    case 'rematch': {
      const { room, player } = ctx;
      if (!room || !player) return;
      if (room.phase !== 'results') return;
      player.rematch = true;
      const o = other(room, player);
      if (o && (o.rematch || !o.connected)) {
        resetRoom(room);
      }
      touch(room);
      broadcast(room);
      break;
    }

    case 'leave': {
      const { room, player } = ctx;
      if (!room || !player) return;
      const o = other(room, player);
      if (o && o.ws) send(o.ws, { type: 'ended', message: '对方已离开房间' });
      rooms.delete(room.code);
      ws._ctx = {};
      reply(ws, 'left', '已离开房间');
      break;
    }

    default:
      break;
  }
}

wss.on('connection', (ws) => {
  ws._ctx = {};
  ws.on('message', (raw) => {
    try {
      handleMessage(ws, raw.toString());
    } catch (err) {
      console.error('message error', err);
      reply(ws, 'error', '服务器处理出错');
    }
  });
  ws.on('close', () => {
    const { room, player } = ws._ctx || {};
    if (!room || !player) return;
    player.connected = false;
    player.ws = null;
    touch(room);
    broadcast(room);
  });
});

/* ---------------- static server ---------------- */

function staticHandler(req, res) {
  const url = new URL(req.url, 'http://localhost');
  let pathname = decodeURIComponent(url.pathname);

  if (pathname === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('ok');
    return;
  }

  if (pathname === '/' || /^\/room\/[A-Za-z0-9]{3,8}$/.test(pathname)) {
    pathname = '/index.html';
  }

  const filePath = path.join(PUBLIC_DIR, path.normalize(pathname).replace(/^(\.\.[/\\])+/, ''));
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('forbidden');
    return;
  }

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('not found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Security-Policy':
        "default-src 'self'; connect-src 'self' ws: wss:; style-src 'self' 'unsafe-inline'; img-src 'self' data:; script-src 'self'",
      'Cache-Control': (ext === '.html' || ext === '.js' || ext === '.css')
        ? 'no-cache'
        : 'public, max-age=300'
    });
    res.end(data);
  });
}

const server = http.createServer(staticHandler);

// WebSocket 走手动 upgrade，路径固定为 /ws
server.on('upgrade', (req, socket, head) => {
  if (req.url && req.url.split('?')[0] !== '/ws') {
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit('connection', ws, req);
  });
});

setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    if (now - room.updatedAt > ROOM_TTL) rooms.delete(code);
  }
}, 5 * 60 * 1000).unref();

server.listen(PORT, '0.0.0.0', () => {
  console.log('listening on ' + PORT);
});

'use strict';

const $ = (id) => document.getElementById(id);

const S = {
  ws: null,
  connected: false,
  code: null,
  token: null,
  phase: null,
  you: {},
  partner: {},
  questions: [],
  answers: {},
  hidden: [],
  partnerQuestions: [],
  guesses: {},
  result: null,
  rematch: { you: false, partner: false },
  drawnCount: 0,
  cycle: 0,
  rankDraft: {},
  idx: 0,
  mode: 'simple',
  boards: [],
  retry: null
};

const BOARD_META = {
  内核三观: '世界观 · 人生观 · 价值观',
  生活切片: '作息 · 饮食 · 旅行 · 怪癖',
  亲密关系: '爱情 · 沟通 · 边界',
  成长来处: '童年 · 朋友 · 挫折',
  未来蓝图: '婚姻 · 生育 · 养老',
  趣味脑洞: '假设 · 快问快答'
};

/* ---------------- 网络 ---------------- */

function connect() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(proto + '//' + location.host + '/ws');
  S.ws = ws;

  ws.onopen = () => {
    S.connected = true;
    setConn('在线', 'online');
    const saved = loadSaved();
    if (saved) ws.send(JSON.stringify({ type: 'rejoin', code: saved.code, token: saved.token }));
  };

  ws.onclose = () => {
    S.connected = false;
    setConn('重连中…', 'offline');
    clearTimeout(S.retry);
    S.retry = setTimeout(connect, 1500);
  };

  ws.onerror = () => {};

  ws.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch (e) { return; }
    handle(msg);
  };
}

function send(payload) {
  if (S.ws && S.ws.readyState === 1) S.ws.send(JSON.stringify(payload));
}

function setConn(text, cls) {
  const el = $('conn');
  el.textContent = text;
  el.className = 'conn ' + (cls || '');
}

function loadSaved() {
  try {
    const raw = localStorage.getItem('cq_session');
    return raw ? JSON.parse(raw) : null;
  } catch (e) { return null; }
}

function saveSession() {
  if (!S.code || !S.token) return;
  localStorage.setItem('cq_session', JSON.stringify({ code: S.code, token: S.token }));
}

function clearSession() { localStorage.removeItem('cq_session'); }

/* ---------------- 消息处理 ---------------- */

function handle(msg) {
  if (msg.type === 'joined') {
    S.code = msg.code;
    S.token = msg.token;
    saveSession();
    return;
  }
  if (msg.type === 'state') return applyState(msg);
  if (msg.type === 'error') {
    toast(msg.message || '出错了');
    if (/房间不存在|重连凭证无效|房间已满/.test(msg.message || '')) {
      clearSession();
      if (S.phase !== null) location.href = '/';
    }
    return;
  }
  if (msg.type === 'ended') {
    toast(msg.message || '房间已结束');
    clearSession();
    setTimeout(() => { location.href = '/'; }, 900);
    return;
  }
  if (msg.type === 'left') {
    clearSession();
    location.href = '/';
  }
}

function applyState(s) {
  const prev = S.phase;
  const prevCycle = S.cycle || 0;
  S.phase = s.phase;
  S.code = s.code;
  S.you = s.you || {};
  S.partner = s.partner || {};
  S.questions = s.questions || [];
  S.answers = s.answers || {};
  // 本地排序草稿优先：连点时不被尚未更新的回包回退
  Object.keys(S.rankDraft).forEach((k) => {
    S.answers[k] = { order: S.rankDraft[k].slice() };
  });
  S.hidden = s.hidden || [];
  S.partnerQuestions = s.partnerQuestions || [];
  S.guesses = s.guesses || {};
  S.result = s.result || null;
  S.rematch = s.rematch || { you: false, partner: false };
  S.drawnCount = s.drawnCount || 0;
  S.cycle = s.cycle || 0;

  if (S.cycle > prevCycle) {
    toast('本房间题库已轮完一遍，开始新一轮');
  }

  if (prev !== s.phase) {
    S.idx = 0;
    S.rankDraft = {};
    renderScreen();
  } else {
    patchScreen();
  }
}

/* ---------------- 渲染 ---------------- */

function showScreen(id) {
  document.querySelectorAll('.screen').forEach((el) => el.classList.remove('active'));
  const el = $(id);
  if (el) el.classList.add('active');
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function renderScreen() {
  switch (S.phase) {
    case 'setup': showScreen('screen-setup'); renderSetup(); break;
    case 'phase1': showScreen('screen-play'); S.idx = 0; renderPlay('answer'); break;
    case 'reveal': showScreen('screen-reveal'); renderReveal(); break;
    case 'phase2': showScreen('screen-play'); S.idx = 0; renderPlay('guess'); break;
    case 'results': showScreen('screen-result'); renderResult(); break;
    default: showScreen('screen-home');
  }
}

function patchScreen() {
  if (S.phase === 'setup') { renderSetupState(); renderPartnerLine(); }
  else if (S.phase === 'phase1') {
    updatePartnerProgress();
    if (S.you.phase1Done) renderQuestion();
    else updateSubmitUI(doneCount(), curQuestions().length);
  } else if (S.phase === 'phase2') {
    updatePartnerProgress();
    updateSubmitUI(doneCount(), curQuestions().length);
  } else if (S.phase === 'reveal') renderPartnerLine();
  else if (S.phase === 'results') updateRematchUI();
}

/* ---------- 首页 ---------- */

function initHome() {
  const savedName = localStorage.getItem('cq_name') || '';
  if (savedName) $('name').value = savedName;

  const m = location.pathname.match(/^\/room\/([A-Za-z0-9]{3,8})$/);
  if (m) {
    $('code').value = m[1];
    $('code').scrollIntoView({ block: 'center' });
  }

  $('btn-create').addEventListener('click', () => {
    const name = ($('name').value || '').trim();
    if (!name) return toast('先填个昵称');
    localStorage.setItem('cq_name', name);
    send({ type: 'create', name });
  });

  const join = () => {
    const name = ($('name').value || '').trim();
    const code = ($('code').value || '').trim();
    if (!name) return toast('先填个昵称');
    if (!/^\d{4,6}$/.test(code)) return toast('房间码是 4 位数字');
    localStorage.setItem('cq_name', name);
    send({ type: 'join', code, name });
  };
  $('btn-join').addEventListener('click', join);
  $('code').addEventListener('keydown', (e) => { if (e.key === 'Enter') join(); });
}

/* ---------- 选板块 ---------- */

function buildBoards() {
  const wrap = $('boards');
  wrap.innerHTML = '';
  Object.keys(BOARD_META).forEach((name) => {
    const b = document.createElement('button');
    b.className = 'board';
    b.dataset.board = name;
    b.innerHTML = '<b>' + name + '</b><span>' + BOARD_META[name] + '</span>';
    b.addEventListener('click', () => toggleBoard(name));
    wrap.appendChild(b);
  });
}

function toggleBoard(name) {
  if (S.you.submitted) return;
  const i = S.boards.indexOf(name);
  if (i >= 0) S.boards.splice(i, 1);
  else {
    if (S.boards.length >= 6) return toast('最多选 6 个');
    S.boards.push(name);
  }
  renderSetupState();
}

function renderSetupState() {
  const locked = !!S.you.submitted;
  document.querySelectorAll('.board').forEach((el) => {
    el.classList.toggle('on', S.boards.includes(el.dataset.board));
    el.disabled = locked;
  });
  document.querySelectorAll('.mode').forEach((el) => {
    el.classList.toggle('active', el.dataset.mode === S.mode);
    el.disabled = locked;
  });

  const k = S.boards.length;
  const n = S.mode === 'simple' ? 30 : 20 + 10 * k;
  $('pick-count').textContent = '已选 ' + k + ' / 6';
  $('count-preview').textContent = k === 0 ? '先选至少 1 个板块' : '预计 ' + n + ' 题';
  $('btn-confirm').disabled = locked || k === 0;
  $('btn-confirm').textContent = locked ? '已提交，等待对方' : '确认，开始答题';
  $('setup-note').textContent = locked ? '对方也确认后自动开始' : '';
  const dn = $('drawn-note');
  if (dn) {
    dn.textContent = S.drawnCount > 0
      ? '本房间已抽过 ' + S.drawnCount + ' 题，下一局优先抽没出过的题'
      : '';
  }
}

function renderPartnerLine() {
  const p = S.partner || {};
  let text = '等待加入…';
  if (p.joined) {
    if (!p.connected) text = p.name + ' 掉线了';
    else if (S.phase === 'setup') text = p.submitted ? p.name + ' 已选好' : p.name + ' 正在选…';
    else if (S.phase === 'reveal') text = p.visibilityDone ? p.name + ' 已确认' : p.name + ' 正在设置';
    else text = p.name;
  }
  const el = $('partner-state');
  if (el) el.textContent = text;
}

function renderSetup() {
  $('room-code').textContent = S.code || '----';
  S.boards = Array.isArray(S.you.boards) ? S.you.boards.slice() : [];
  S.mode = S.you.mode || 'simple';
  renderSetupState();
  renderPartnerLine();
}

function initSetup() {
  buildBoards();
  document.querySelectorAll('.mode').forEach((el) => {
    el.addEventListener('click', () => {
      if (S.you.submitted) return;
      S.mode = el.dataset.mode;
      renderSetupState();
    });
  });
  $('btn-confirm').addEventListener('click', () => {
    if (S.you.submitted) return;
    if (!S.boards.length) return toast('至少选 1 个板块');
    send({ type: 'select', mode: S.mode, boards: S.boards });
  });
  $('btn-copy').addEventListener('click', async () => {
    const url = location.origin + '/room/' + S.code;
    try {
      await navigator.clipboard.writeText(url);
      toast('邀请链接已复制');
    } catch (e) {
      const ta = document.createElement('textarea');
      ta.value = url;
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); toast('邀请链接已复制'); }
      catch (err) { toast(url); }
      document.body.removeChild(ta);
    }
  });

  let leaveArmed = false;
  let leaveTimer = null;
  $('btn-leave').addEventListener('click', () => {
    const btn = $('btn-leave');
    if (!leaveArmed) {
      leaveArmed = true;
      btn.textContent = '再点一次确认退出';
      btn.classList.add('confirming');
      clearTimeout(leaveTimer);
      leaveTimer = setTimeout(() => {
        leaveArmed = false;
        btn.textContent = '退出房间';
        btn.classList.remove('confirming');
      }, 3000);
      return;
    }
    clearTimeout(leaveTimer);
    leaveArmed = false;
    send({ type: 'leave' });
  });
}

/* ---------- 答题 / 猜题 ---------- */

function isGuess() { return S.phase === 'phase2'; }
function curQuestions() { return isGuess() ? S.partnerQuestions : S.questions; }
function curAnswers() { return isGuess() ? S.guesses : S.answers; }

function isDone(q, a) {
  if (!a) return false;
  if (q.type === 'rank') return Array.isArray(a.order) && a.order.length === q.items.length;
  return !!a.choice;
}

function doneCount() {
  const qs = curQuestions();
  const ans = curAnswers();
  let n = 0;
  qs.forEach((q, i) => { if (isDone(q, ans[i])) n += 1; });
  return n;
}

function renderPlay(mode) {
  $('play-kicker').textContent = mode === 'guess' ? '第 2 阶段 · 猜猜 TA 选了什么' : '第 1 阶段 · 我的答案';
  $('btn-submit').textContent = mode === 'guess' ? '提交猜测' : '提交本阶段';
  renderQuestion();
  updatePartnerProgress();
}

function renderQuestion() {
  const qs = curQuestions();
  if (!qs.length) return;
  S.idx = Math.max(0, Math.min(S.idx, qs.length - 1));
  const q = qs[S.idx];
  const ans = curAnswers();

  $('q-board').textContent = q.board;
  $('q-sub').textContent = q.sub;
  $('q-text').textContent = q.text;
  $('play-counter').textContent = (S.idx + 1) + ' / ' + qs.length;

  const done = doneCount();
  $('play-bar').style.width = Math.round((done / qs.length) * 100) + '%';

  const locked = !isGuess() && !!S.you.phase1Done;
  if (q.type === 'rank') renderRank(q, ans[S.idx], locked);
  else renderChoice(q, ans[S.idx], locked);

  $('btn-prev').disabled = S.idx === 0;
  $('btn-next').disabled = S.idx === qs.length - 1;
  updateSubmitUI(done, qs.length);
}

function renderChoice(q, picked, locked) {
  const wrap = $('options');
  wrap.innerHTML = '';
  $('e-wrap').hidden = !(picked && picked.choice === 'E');

  ['A', 'B', 'C', 'D'].forEach((L, i) => {
    const btn = document.createElement('button');
    btn.className = 'opt' + (picked && picked.choice === L ? ' on' : '') + (locked ? ' locked' : '');
    btn.innerHTML = '<span class="letter">' + L + '</span><span>' + escapeHtml(q.options[i]) + '</span>';
    if (!locked) btn.addEventListener('click', () => choose(L));
    wrap.appendChild(btn);
  });
  const eBtn = document.createElement('button');
  eBtn.className = 'opt' + (picked && picked.choice === 'E' ? ' on' : '') + (locked ? ' locked' : '');
  eBtn.innerHTML = '<span class="letter">E</span><span>' + (isGuess() ? '其他（TA 自己填的）' : '其他（自己填，最多 20 字）') + '</span>';
  if (!locked) eBtn.addEventListener('click', () => choose('E'));
  wrap.appendChild(eBtn);

  const input = $('e-input');
  if (picked && picked.choice === 'E') {
    input.value = picked.text || '';
    input.placeholder = isGuess() ? '猜 TA 会补充什么（可不填）' : '补充你的答案（最多 20 字）';
    input.disabled = !!locked;
    $('e-count').textContent = input.value.length + ' / 20';
  } else {
    input.disabled = false;
  }
}

function renderRank(q, picked, locked) {
  const wrap = $('options');
  wrap.innerHTML = '';
  $('e-wrap').hidden = true;

  const order = (S.rankDraft[S.idx] || (picked && picked.order) || []).slice();
  const pick = picked && Number.isInteger(picked.pick) ? picked.pick : -1;

  const tip = document.createElement('div');
  tip.className = 'hint';
  tip.style.margin = '0 0 10px';
  tip.textContent = locked
    ? '已提交，排序已锁定'
    : (isGuess()
      ? '猜猜 TA 把哪一项排在第一：'
      : '按你的优先级依次点击，排出第 1、2、3…；再点一次可取消。');
  wrap.appendChild(tip);

  q.items.forEach((item, i) => {
    const btn = document.createElement('button');
    let mark = '';
    let on = false;
    if (isGuess()) {
      on = pick === i;
      mark = on ? '1' : String(i + 1);
    } else {
      const pos = order.indexOf(i);
      on = pos >= 0;
      mark = pos >= 0 ? String(pos + 1) : '·';
    }
    btn.className = 'opt' + (on ? ' on' : '') + (locked ? ' locked' : '');
    btn.innerHTML = '<span class="letter">' + mark + '</span><span>' + escapeHtml(item) + '</span>';
    if (locked) { wrap.appendChild(btn); return; }
    btn.addEventListener('click', () => {
      if (isGuess()) {
        const ans = curAnswers();
        ans[S.idx] = { pick: i };
        renderRank(q, ans[S.idx]);
        syncProgress();
        sendCur(S.idx);
      } else {
        const ans = curAnswers();
        const cur = ans[S.idx] && Array.isArray(ans[S.idx].order) ? ans[S.idx].order.slice() : [];
        const at = cur.indexOf(i);
        if (at >= 0) cur.splice(at, 1);
        else cur.push(i);
        ans[S.idx] = { order: cur };
        S.rankDraft[S.idx] = cur.slice();
        renderRank(q, ans[S.idx]);
        syncProgress();
        // 每次点击都同步草稿，避免回包把没排完的排序覆盖掉
        sendCur(S.idx);
      }
    });
    wrap.appendChild(btn);
  });
}

function choose(letter) {
  if (!isGuess() && S.you.phase1Done) return;
  const qs = curQuestions();
  if (!qs.length) return;
  const ans = curAnswers();
  const prev = ans[S.idx] || {};
  ans[S.idx] = { choice: letter, text: prev.text || '' };
  renderChoice(qs[S.idx], ans[S.idx]);
  syncProgress();
  sendCur(S.idx);
}

function sendCur(index) {
  const q = curQuestions()[index];
  const a = curAnswers()[index];
  if (!q || !a) return;
  if (isGuess()) {
    if (q.type === 'rank') send({ type: 'guess', index, pick: a.pick });
    else send({ type: 'guess', index, choice: a.choice, text: a.text || '' });
  } else {
    if (q.type === 'rank') send({ type: 'answer', index, order: a.order });
    else send({ type: 'answer', index, choice: a.choice, text: a.text || '' });
  }
}

function syncProgress() {
  const qs = curQuestions();
  const done = doneCount();
  $('play-bar').style.width = Math.round((done / qs.length) * 100) + '%';
  $('btn-submit').disabled = done < qs.length;
}

function updateSubmitUI(done, total) {
  const btn = $('btn-submit');
  const note = $('play-note');
  if (isGuess()) {
    btn.textContent = '提交猜测';
    btn.disabled = done < total;
    note.textContent = done < total ? '还有 ' + (total - done) + ' 题没猜' : '全部猜完，提交后出结果';
    return;
  }
  if (S.you.phase1Done) {
    btn.textContent = '已提交，等待对方';
    btn.disabled = true;
    note.textContent = '已提交并暂存在房间，掉线也不会丢';
    return;
  }
  if (done >= total) {
    btn.textContent = '确认提交';
    btn.disabled = false;
    note.textContent = '全部答完，确认后进入下一阶段';
  } else {
    btn.textContent = '还有 ' + (total - done) + ' 题未答';
    btn.disabled = true;
    note.textContent = '';
  }
}

function initPlay() {
  $('btn-prev').addEventListener('click', () => {
    if (S.idx > 0) { S.idx -= 1; renderQuestion(); }
  });
  $('btn-next').addEventListener('click', () => {
    const qs = curQuestions();
    if (S.idx < qs.length - 1) { S.idx += 1; renderQuestion(); }
  });
  $('btn-submit').addEventListener('click', () => {
    const qs = curQuestions();
    const ans = curAnswers();
    if (doneCount() < qs.length) {
      const i = qs.findIndex((q, k) => !isDone(q, ans[k]));
      if (i >= 0) { S.idx = i; renderQuestion(); }
      return toast(isGuess() ? '还有题目没猜' : '还有题目没答');
    }
    if (!isGuess()) {
      if (S.you.phase1Done) return;
      $('btn-submit').disabled = true;
      $('play-note').textContent = '正在提交…';
      send({ type: 'submit' });
      return;
    }
    toast('已提交，等待对方');
    $('btn-submit').disabled = true;
  });
  $('e-input').addEventListener('input', (e) => {
    $('e-count').textContent = e.target.value.length + ' / 20';
  });
  $('e-input').addEventListener('blur', (e) => {
    const q = curQuestions()[S.idx];
    if (!q || q.type === 'rank') return;
    const ans = curAnswers();
    const cur = ans[S.idx];
    if (cur && cur.choice === 'E') {
      cur.text = e.target.value.slice(0, 20);
      sendCur(S.idx);
    }
  });
}

function updatePartnerProgress() {
  const p = S.partner || {};
  const total = p.total || 0;
  const done = isGuess() ? p.guessed : p.answered;
  const finished = !isGuess() && p.phase1Done;
  const pct = finished ? 100 : (total ? Math.min(100, Math.round((done / total) * 100)) : 0);
  $('partner-bar').style.width = pct + '%';
  $('partner-count').textContent = finished ? '已提交' : (total ? done + ' / ' + total : '0 / 0');
}

/* ---------- 可见性 ---------- */

let hiddenSel = new Set();

function renderReveal() {
  hiddenSel = new Set(Array.isArray(S.hidden) ? S.hidden : []);
  const list = $('reveal-list');
  list.innerHTML = '';
  S.questions.forEach((q, i) => {
    const a = S.answers[i];
    if (!a) return;
    const row = document.createElement('label');
    row.className = 'reveal-item';
    row.innerHTML =
      '<input type="checkbox" data-i="' + i + '"' + (hiddenSel.has(i) ? ' checked' : '') + ' />' +
      '<span class="q">' + escapeHtml(q.text) +
      '<br /><span class="a">我的答案：' + describe(q, a) + '</span></span>';
    row.querySelector('input').addEventListener('change', (e) => {
      const i2 = Number(e.target.dataset.i);
      if (e.target.checked) hiddenSel.add(i2); else hiddenSel.delete(i2);
    });
    list.appendChild(row);
  });
  $('btn-reveal-done').disabled = !!S.you.visibilityDone;
  $('btn-reveal-done').textContent = S.you.visibilityDone ? '已确认，等待对方' : '确认，进入互猜';
  const rn = $('reveal-note');
  if (rn) {
    rn.textContent = (S.partner && S.partner.connected === false)
      ? '对方已提交并暂存，人暂时离线——等 TA 回来确认就能继续'
      : '';
  }
  renderPartnerLine();
}

function initReveal() {
  $('btn-hide-all').addEventListener('click', () => {
    hiddenSel = new Set(S.questions.map((_, i) => i));
    syncRevealChecks();
  });
  $('btn-show-all').addEventListener('click', () => {
    hiddenSel = new Set();
    syncRevealChecks();
  });
  $('btn-reveal-done').addEventListener('click', () => {
    if (S.you.visibilityDone) return;
    send({ type: 'visibility', hidden: [...hiddenSel] });
  });
}

function syncRevealChecks() {
  document.querySelectorAll('#reveal-list input').forEach((el) => {
    el.checked = hiddenSel.has(Number(el.dataset.i));
  });
}

/* ---------- 结果 ---------- */

function describe(q, a) {
  if (!a) return '—';
  if (q.type === 'rank') {
    if (!Array.isArray(a.order)) return '—';
    return a.order.map((idx, k) => (k + 1) + '.' + q.items[idx]).join(' · ');
  }
  if (a.choice === 'E') return 'E · ' + (a.text ? escapeHtml(a.text) : '其他');
  const i = 'ABCD'.indexOf(a.choice);
  return a.choice + ' · ' + escapeHtml(q.options[i] || '');
}

function describeGuess(q, e) {
  if (q.type === 'rank') {
    if (!Number.isInteger(e.guess)) return '—';
    return '第 1 名选「' + q.items[e.guess] + '」';
  }
  if (e.guess === 'E') return 'E · ' + (e.guessText ? escapeHtml(e.guessText) : '其他');
  const i = 'ABCD'.indexOf(e.guess);
  return e.guess + ' · ' + escapeHtml(q.options[i] || '');
}

function renderResult() {
  const r = S.result;
  if (!r) return;
  const rate = Math.round((r.overall.rate || 0) * 100);
  $('ring').style.setProperty('--p', rate);
  $('ring-num').textContent = rate + '%';
  $('ring-sub').textContent =
    '共 ' + r.overall.total + ' 题计分，猜对 ' + r.overall.correct + ' 题' +
    (r.overall.excluded ? '；' + r.overall.excluded + ' 题因选了 E 不计分' : '');

  const bs = $('board-stats');
  bs.innerHTML = '';
  r.boards.forEach((b) => {
    const pct = Math.round((b.rate || 0) * 100);
    const row = document.createElement('div');
    row.className = 'stat-row';
    row.innerHTML =
      '<div class="top"><b>' + b.board + '</b><span>' + b.correct + '/' + b.total + ' · ' + pct + '%</span></div>' +
      '<div class="bar"><i style="width:' + pct + '%"></i></div>';
    bs.appendChild(row);
  });

  const det = $('details');
  det.innerHTML = '';
  const all = [...(r.mine || []), ...(r.theirs || [])];
  all.forEach((e) => {
    const q = { type: e.type, options: e.options, items: e.items };
    const div = document.createElement('div');
    div.className = 'detail';

    let status;
    if (e.excluded) status = '<span class="skip">不计分（含 E）</span>';
    else if (e.ok) status = '<span class="ok">猜对了</span>';
    else status = '<span class="bad">没猜中</span>';

    let answerLine;
    if (e.owner === 'me') {
      answerLine = '我的答案：' + describe(q, { choice: e.answer, text: e.answerText, order: e.answer });
    } else if (e.hidden) {
      answerLine = 'TA 的答案：<span class="hidden-answer">对方选择隐藏</span>';
    } else {
      answerLine = 'TA 的答案：' + describe(q, { choice: e.answer, text: e.answerText, order: e.answer });
    }

    div.innerHTML =
      '<div class="dt">' + escapeHtml(e.text) + '</div>' +
      '<div class="meta">' + e.board + ' · ' + e.sub + '</div>' +
      '<div class="meta">' + answerLine + '</div>' +
      '<div class="meta">猜的：' + describeGuess(q, e) + ' · ' + status + '</div>';
    det.appendChild(div);
  });

  updateRematchUI();
}

function updateRematchUI() {
  const rm = S.rematch || {};
  const rb = $('btn-rematch');
  if (!rb) return;
  if (rm.you) {
    rb.textContent = '等待对方同意…';
    rb.disabled = true;
  } else if (rm.partner) {
    rb.textContent = '同意，再来一局';
    rb.disabled = false;
  } else {
    rb.textContent = '再来一局';
    rb.disabled = false;
  }
  const note = $('rematch-note');
  if (note) note.textContent = rm.partner && !rm.you ? '对方想再来一局' : '';
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  if (typeof ctx.roundRect === 'function') {
    ctx.roundRect(x, y, w, h, r);
    return;
  }
  const rr = Math.min(r, w / 2, h / 2);
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

function renderResultCanvas() {
  const r = S.result;
  if (!r) return null;
  const W = 1080;
  const H = 1520;
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const ctx = c.getContext('2d');
  const F = (size, weight) => (weight || 400) + ' ' + size + 'px "PingFang SC","Microsoft YaHei",system-ui,sans-serif';

  const bg = ctx.createLinearGradient(0, 0, W, H);
  bg.addColorStop(0, '#fff8f4');
  bg.addColorStop(0.55, '#ffeef0');
  bg.addColorStop(1, '#f3eefc');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  const g1 = ctx.createRadialGradient(170, 60, 0, 170, 60, 460);
  g1.addColorStop(0, 'rgba(255,190,205,0.5)');
  g1.addColorStop(1, 'rgba(255,190,205,0)');
  ctx.fillStyle = g1;
  ctx.fillRect(0, 0, W, 720);

  const g2 = ctx.createRadialGradient(960, 180, 0, 960, 180, 440);
  g2.addColorStop(0, 'rgba(205,196,255,0.45)');
  g2.addColorStop(1, 'rgba(205,196,255,0)');
  ctx.fillStyle = g2;
  ctx.fillRect(420, 0, 660, 720);

  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = '#b93c55';
  ctx.font = F(30, 700);
  ctx.fillText('同频 · 恋人间答', W / 2, 102);

  const px = 64;
  const py = 150;
  const pw = W - 128;
  const ph = 1150;
  ctx.save();
  ctx.shadowColor = 'rgba(120,60,80,0.16)';
  ctx.shadowBlur = 40;
  ctx.shadowOffsetY = 14;
  roundRect(ctx, px, py, pw, ph, 44);
  ctx.fillStyle = '#ffffff';
  ctx.fill();
  ctx.restore();

  const shortName = (s) => {
    const v = String(s || '').trim();
    if (!v) return '神秘人';
    return v.length > 8 ? v.slice(0, 8) + '…' : v;
  };
  ctx.fillStyle = '#2a1f28';
  ctx.font = F(50, 700);
  ctx.fillText(shortName(S.you.name) + '  ×  ' + shortName(S.partner.name), W / 2, 272);

  ctx.fillStyle = '#8a7a86';
  ctx.font = F(26);
  ctx.fillText('总默契度', W / 2, 340);

  const cx = W / 2;
  const cy = 545;
  const rad = 146;
  ctx.lineWidth = 26;
  ctx.lineCap = 'round';
  ctx.strokeStyle = '#f1e6ea';
  ctx.beginPath();
  ctx.arc(cx, cy, rad, 0, Math.PI * 2);
  ctx.stroke();

  const rate = Math.max(0, Math.min(1, r.overall.rate || 0));
  const ringGrad = ctx.createLinearGradient(cx - rad, cy - rad, cx + rad, cy + rad);
  ringGrad.addColorStop(0, '#f28fa1');
  ringGrad.addColorStop(1, '#b93c55');
  ctx.strokeStyle = ringGrad;
  ctx.beginPath();
  ctx.arc(cx, cy, rad, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * rate);
  ctx.stroke();

  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#2a1f28';
  ctx.font = F(92, 800);
  ctx.fillText(Math.round(rate * 100) + '%', cx, cy + 6);
  ctx.textBaseline = 'alphabetic';

  ctx.fillStyle = '#8a7a86';
  ctx.font = F(26);
  const sub = '共 ' + r.overall.total + ' 题计分 · 猜对 ' + r.overall.correct + ' 题'
    + (r.overall.excluded ? ' · ' + r.overall.excluded + ' 题含 E 不计分' : '');
  ctx.fillText(sub, W / 2, 766);

  ctx.strokeStyle = '#f0e6ea';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(px + 56, 806);
  ctx.lineTo(px + pw - 56, 806);
  ctx.stroke();

  let y = 862;
  const rowH = 68;
  r.boards.forEach((b) => {
    const pct = Math.round((b.rate || 0) * 100);
    ctx.textAlign = 'left';
    ctx.fillStyle = '#2a1f28';
    ctx.font = F(30, 600);
    ctx.fillText(b.board, px + 56, y);
    ctx.textAlign = 'right';
    ctx.fillStyle = '#8a7a86';
    ctx.font = F(26);
    ctx.fillText(b.correct + '/' + b.total + ' · ' + pct + '%', px + pw - 56, y);

    const barW = pw - 112;
    const barH = 12;
    const barY = y + 20;
    roundRect(ctx, px + 56, barY, barW, barH, 6);
    ctx.fillStyle = '#f3e8ec';
    ctx.fill();
    const bw = barW * (b.rate || 0);
    if (bw > 1) {
      roundRect(ctx, px + 56, barY, Math.max(bw, 10), barH, 6);
      ctx.fillStyle = '#d9526b';
      ctx.fill();
    }
    y += rowH;
  });

  const date = new Date().toLocaleDateString('zh-CN');
  const qrSize = 150;
  const qrX = W - 64 - qrSize;
  const qrY = 1330;
  const qrOk = drawQr(ctx, location.origin + '/', qrX, qrY, qrSize);

  ctx.textAlign = 'left';
  ctx.fillStyle = '#b93c55';
  ctx.font = F(34, 700);
  ctx.fillText(qrOk ? '扫码，和 TA 开一局' : '同频 · 恋人间答', 64, 1382);
  ctx.fillStyle = '#8a7a86';
  ctx.font = F(26);
  ctx.fillText('同频 · 恋人间答', 64, 1428);
  ctx.fillStyle = '#a08d99';
  ctx.font = F(22);
  ctx.fillText('房间 ' + S.code + ' · ' + date, 64, 1468);

  return c;
}

function drawQr(ctx, text, x, y, size) {
  if (typeof qrcode !== 'function') return false;
  try {
    const qr = qrcode(0, 'M');
    qr.addData(text);
    qr.make();
    const count = qr.getModuleCount();
    const quiet = 4;
    const total = count + quiet * 2;
    const cell = Math.max(1, Math.floor(size / total));
    const used = cell * total;
    const ox = x + Math.floor((size - used) / 2);
    const oy = y + Math.floor((size - used) / 2);
    roundRect(ctx, ox, oy, used, used, 12);
    ctx.fillStyle = '#ffffff';
    ctx.fill();
    ctx.fillStyle = '#2a1f28';
    for (let row = 0; row < count; row += 1) {
      for (let col = 0; col < count; col += 1) {
        if (qr.isDark(row, col)) {
          ctx.fillRect(ox + (col + quiet) * cell, oy + (row + quiet) * cell, cell, cell);
        }
      }
    }
    return true;
  } catch (e) {
    return false;
  }
}

function exportResultImage() {
  const c = renderResultCanvas();
  if (!c) return toast('还没有结果可以保存');
  try {
    c.toBlob((blob) => {
      if (!blob) return toast('生成失败，请重试');
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = '同频默契度-' + S.code + '.png';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      toast('结果图片已生成');
    }, 'image/png');
  } catch (e) {
    toast('生成失败：' + e.message);
  }
}

function fitText(ctx, text, maxWidth) {
  let s = String(text || '');
  if (ctx.measureText(s).width <= maxWidth) return s;
  while (s.length > 1 && ctx.measureText(s + '…').width > maxWidth) s = s.slice(0, -1);
  return s + '…';
}

function wrapText(ctx, text, maxWidth, maxLines) {
  const chars = Array.from(String(text || ''));
  const lines = [];
  let line = '';
  for (const ch of chars) {
    if (ctx.measureText(line + ch).width > maxWidth && line) {
      lines.push(line);
      line = ch;
      if (lines.length === maxLines) break;
    } else {
      line += ch;
    }
  }
  if (lines.length < maxLines && line) lines.push(line);
  if (lines.length >= maxLines) {
    let last = lines[maxLines - 1];
    while (last && ctx.measureText(last + '…').width > maxWidth) last = last.slice(0, -1);
    lines[maxLines - 1] = last + '…';
  }
  return lines;
}

function detailAnswer(e) {
  if (e.answer === null || e.answer === undefined) return '对方选择隐藏';
  if (e.type === 'rank') {
    if (!Array.isArray(e.answer)) return '—';
    return e.answer.map((idx, k) => (k + 1) + '.' + e.items[idx]).join(' ');
  }
  if (e.answer === 'E') return 'E · ' + (e.answerText || '其他');
  const i = 'ABCD'.indexOf(e.answer);
  return e.answer + ' · ' + ((e.options && e.options[i]) || '');
}

function detailGuess(e) {
  if (e.type === 'rank') {
    if (!Number.isInteger(e.guess)) return '—';
    return '第 1 名选「' + e.items[e.guess] + '」';
  }
  if (e.guess === 'E') return 'E · ' + (e.guessText || '其他');
  const i = 'ABCD'.indexOf(e.guess);
  return e.guess + ' · ' + ((e.options && e.options[i]) || '');
}

function buildDetailEntries(scope) {
  const r = S.result;
  if (!r) return [];
  let list;
  if (scope === 'me') list = r.mine || [];
  else if (scope === 'partner') list = r.theirs || [];
  else list = [...(r.mine || []), ...(r.theirs || [])];
  return list.map((e) => ({ ...e }));
}

function detailTitle(scope) {
  if (scope === 'me') return '我的题 · 答题详情';
  if (scope === 'partner') return 'TA 的题 · 答题详情';
  return '答题详情';
}

function detailStats(entries) {
  let total = 0;
  let correct = 0;
  let excluded = 0;
  entries.forEach((e) => {
    if (e.excluded) excluded += 1;
    else {
      total += 1;
      if (e.ok) correct += 1;
    }
  });
  return { total, correct, excluded };
}

function renderDetailPage(entries, pageIndex, pageCount, scope, stats) {
  const W = 1080;
  const headerH = 340;
  const rowH = 190;
  const footerH = 100;
  const H = headerH + entries.length * rowH + footerH;
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const ctx = c.getContext('2d');
  const F = (size, weight) => (weight || 400) + ' ' + size + 'px "PingFang SC","Microsoft YaHei",system-ui,sans-serif';

  ctx.fillStyle = '#fffaf8';
  ctx.fillRect(0, 0, W, H);

  const bar = ctx.createLinearGradient(0, 0, W, 0);
  bar.addColorStop(0, '#f6b8c3');
  bar.addColorStop(1, '#d9526b');
  ctx.fillStyle = bar;
  ctx.fillRect(0, 0, W, 8);

  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = '#b93c55';
  ctx.font = F(24, 700);
  ctx.fillText('同频 · 恋人间答', 64, 82);

  ctx.fillStyle = '#2a1f28';
  ctx.font = F(52, 800);
  ctx.fillText(detailTitle(scope), 64, 160);

  const shortName = (s) => {
    const v = String(s || '').trim();
    if (!v) return '神秘人';
    return v.length > 8 ? v.slice(0, 8) + '…' : v;
  };
  ctx.fillStyle = '#8a7a86';
  ctx.font = F(28);
  ctx.fillText(shortName(S.you.name) + '  ×  ' + shortName(S.partner.name), 64, 214);

  const r = S.result;
  const st = stats || detailStats(entries);
  ctx.font = F(24);
  ctx.fillStyle = '#a08d99';
  ctx.fillText('共 ' + st.total + ' 题计分 · 猜对 ' + st.correct + ' 题'
    + (st.excluded ? ' · 不计分 ' + st.excluded + ' 题' : ''), 64, 262);

  ctx.textAlign = 'right';
  ctx.font = F(22);
  const legend = [
    { text: '— 不计分', color: '#a08d99' },
    { text: '✗ 没猜中', color: '#c9564a' },
    { text: '✓ 猜对', color: '#2f9e6f' }
  ];
  let lx = W - 64;
  legend.forEach((item) => {
    ctx.fillStyle = item.color;
    ctx.fillText(item.text, lx, 262);
    lx -= ctx.measureText(item.text).width + 26;
  });

  ctx.textAlign = 'right';
  ctx.fillStyle = '#b93c55';
  ctx.font = F(26, 700);
  ctx.fillText('第 ' + (pageIndex + 1) + ' / ' + pageCount + ' 页', W - 64, 160);

  ctx.strokeStyle = '#f0e2e7';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(64, 296);
  ctx.lineTo(W - 64, 296);
  ctx.stroke();

  const qWidth = W - 128;
  entries.forEach((e, i) => {
    const y = headerH + i * rowH;
    if (i % 2 === 1) {
      ctx.fillStyle = '#fdf3f6';
      ctx.fillRect(0, y, W, rowH);
    }
    ctx.textAlign = 'left';

    const tag = e.owner === 'me' ? '我的题' : 'TA 的题';
    ctx.font = F(20, 700);
    ctx.fillStyle = e.owner === 'me' ? '#b93c55' : '#7a6aa8';
    ctx.fillText(tag, 64, y + 28);
    const tw = ctx.measureText(tag).width;
    ctx.font = F(20);
    ctx.fillStyle = '#b09aa4';
    ctx.fillText(fitText(ctx, ' · ' + e.board + ' · ' + e.sub, qWidth - tw), 64 + tw, y + 28);

    ctx.fillStyle = '#2a1f28';
    ctx.font = F(31, 600);
    const lines = wrapText(ctx, e.text, qWidth, 2);
    lines.forEach((ln, k) => ctx.fillText(ln, 64, y + 66 + k * 38));

    const answerLabel = e.owner === 'me' ? '我：' : 'TA：';
    ctx.font = F(25);
    ctx.fillStyle = '#8a7a86';
    ctx.fillText(answerLabel, 64, y + 140);
    const labelW = ctx.measureText(answerLabel).width;
    ctx.fillStyle = e.answer === null ? '#b09aa4' : '#2a1f28';
    ctx.fillText(fitText(ctx, detailAnswer(e), qWidth - labelW), 64 + labelW, y + 140);

    const guessLabel = e.owner === 'me' ? 'TA 猜：' : '我猜：';
    ctx.fillStyle = '#8a7a86';
    ctx.fillText(guessLabel, 64, y + 174);
    const gw = ctx.measureText(guessLabel).width;
    const status = e.excluded ? '— 不计分' : (e.ok ? '✓ 猜对' : '✗ 没猜中');
    ctx.font = F(22);
    const statusW = ctx.measureText(status).width;
    ctx.fillStyle = '#4a3b44';
    ctx.font = F(25);
    ctx.fillText(fitText(ctx, detailGuess(e), qWidth - gw - statusW - 24), 64 + gw, y + 174);
    ctx.textAlign = 'right';
    ctx.fillStyle = e.excluded ? '#a08d99' : (e.ok ? '#2f9e6f' : '#c9564a');
    ctx.font = F(22, 700);
    ctx.fillText(status, W - 64, y + 174);
    ctx.textAlign = 'left';

    if (i < entries.length - 1) {
      ctx.strokeStyle = '#f0e2e7';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(64, y + rowH - 8);
      ctx.lineTo(W - 64, y + rowH - 8);
      ctx.stroke();
    }
  });

  ctx.textAlign = 'center';
  ctx.fillStyle = '#a08d99';
  ctx.font = F(22);
  const date = new Date().toLocaleDateString('zh-CN');
  ctx.fillText('房间 ' + S.code + ' · ' + date + ' · 同频', W / 2, H - 40);

  return c;
}

function downloadCanvas(canvas, filename) {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => {
      if (blob) {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 5000);
      }
      resolve();
    }, 'image/png');
  });
}

async function exportDetailImages(scope) {
  const entries = buildDetailEntries(scope);
  if (!entries.length) return toast('这部分还没有题目');
  const perPage = 60;
  const pageCount = Math.ceil(entries.length / perPage);
  const prefix = scope === 'me' ? '我的题' : (scope === 'partner' ? 'TA的题' : '答题详情');
  const stats = detailStats(entries);
  toast('正在生成' + prefix + '，共 ' + pageCount + ' 张…');
  for (let i = 0; i < pageCount; i += 1) {
    const slice = entries.slice(i * perPage, (i + 1) * perPage);
    const canvas = renderDetailPage(slice, i, pageCount, scope, stats);
    await downloadCanvas(canvas, prefix + '-' + S.code + '-' + (i + 1) + 'of' + pageCount + '.png');
    await new Promise((resolve) => setTimeout(resolve, 350));
  }
  toast(pageCount > 1 ? '已生成 ' + pageCount + ' 张，若被浏览器拦截请允许多个下载' : prefix + '已生成');
}

function initResult() {
  $('btn-rematch').addEventListener('click', () => {
    if (S.rematch && S.rematch.you) return;
    send({ type: 'rematch' });
  });
  $('btn-export').addEventListener('click', exportResultImage);

  const choices = $('detail-choices');
  $('btn-export-detail').addEventListener('click', () => {
    choices.hidden = !choices.hidden;
  });
  choices.querySelectorAll('button[data-scope]').forEach((btn) => {
    btn.addEventListener('click', () => {
      choices.hidden = true;
      exportDetailImages(btn.dataset.scope);
    });
  });

  $('btn-home').addEventListener('click', () => {
    clearSession();
    location.href = '/';
  });
}

/* ---------------- 工具 ---------------- */

function escapeHtml(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

let toastTimer = null;
function toast(text) {
  const el = $('toast');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 2200);
}

/* ---------------- 启动 ---------------- */

initHome();
initSetup();
initPlay();
initReveal();
initResult();
showScreen('screen-home');
connect();

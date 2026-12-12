'use strict';

const assert = require('assert');
const WebSocket = require('ws');

const URL = process.env.QUIZ_URL || 'ws://127.0.0.1:3100/ws';
const HTTP = URL.replace('ws://', 'http://').replace('wss://', 'https://').replace('/ws', '');

function client() {
  const ws = new WebSocket(URL);
  const queue = [];
  const waiters = [];
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    const waiter = waiters.shift();
    if (waiter) waiter(msg);
    else queue.push(msg);
  });
  return {
    ws,
    open: () => new Promise((res, rej) => {
      ws.once('open', res);
      ws.once('error', rej);
    }),
    send: (obj) => ws.send(JSON.stringify(obj)),
    next: (timeout = 4000) => new Promise((res, rej) => {
      if (queue.length) return res(queue.shift());
      const t = setTimeout(() => rej(new Error('timeout waiting for message')), timeout);
      waiters.push((m) => { clearTimeout(t); res(m); });
    }),
    until: async (pred, timeout = 6000) => {
      const end = Date.now() + timeout;
      while (Date.now() < end) {
        const m = await new Promise((res, rej) => {
          if (queue.length) return res(queue.shift());
          const t = setTimeout(() => rej(new Error('timeout')), Math.max(200, end - Date.now()));
          waiters.push((x) => { clearTimeout(t); res(x); });
        }).catch(() => null);
        if (m && pred(m)) return m;
      }
      throw new Error('until() timeout');
    },
    close: () => ws.close()
  };
}

async function main() {
  const health = await fetch(HTTP + '/healthz');
  assert.strictEqual(health.status, 200);
  assert.strictEqual((await health.text()).trim(), 'ok');
  console.log('health ok');

  const A = client();
  const B = client();
  await Promise.all([A.open(), B.open()]);

  A.send({ type: 'create', name: '小满' });
  const joinedA = await A.until((m) => m.type === 'joined');
  const code = joinedA.code;
  assert.ok(code);

  B.send({ type: 'join', code, name: '阿远' });
  const joinedB = await B.until((m) => m.type === 'joined');
  assert.strictEqual(joinedB.code, code);

  await A.until((m) => m.type === 'state' && m.partner.joined);
  await B.until((m) => m.type === 'state' && m.partner.joined);
  console.log('room joined', code);

  A.send({ type: 'select', mode: 'simple', boards: ['内核三观', '生活切片'] });
  B.send({ type: 'select', mode: 'detail', boards: ['亲密关系', '成长来处', '未来蓝图'] });

  const aPlay = await A.until((m) => m.type === 'state' && m.phase === 'phase1');
  const bPlay = await B.until((m) => m.type === 'state' && m.phase === 'phase1');

  assert.strictEqual(aPlay.questions.length, 30, 'A 简洁版应为 30 题');
  assert.strictEqual(bPlay.questions.length, 50, 'B 详细版 3 板块应为 50 题');
  assert.ok(!('answers' in aPlay.partner), '结算前不应下发对方答案');
  assert.ok(!aPlay.partnerQuestions, '第一阶段不应下发对方题目');
  console.log('phase1 ok: A=30 B=50');

  // 排序草稿：每次点击都要同步，且未排满不计入已答
  const rankIdx = aPlay.questions.findIndex((q) => q.type === 'rank');
  if (rankIdx >= 0) {
    A.send({ type: 'answer', index: rankIdx, order: [0] });
    const draft = await A.until((m) => m.type === 'state' && m.answers && m.answers[rankIdx] && m.answers[rankIdx].order && m.answers[rankIdx].order.length === 1);
    assert.strictEqual(draft.you.answered, 0, '未排满的排序不应计入已答');
    A.send({ type: 'answer', index: rankIdx, order: [] });
    const emptied = await A.until((m) => m.type === 'state' && m.answers && m.answers[rankIdx] && m.answers[rankIdx].order && m.answers[rankIdx].order.length === 0);
    assert.ok(emptied, '清空排序也应同步到房间');
    A.send({ type: 'answer', index: rankIdx, order: aPlay.questions[rankIdx].items.map((_, k) => k) });
    await A.until((m) => m.type === 'state' && m.you.answered === 1);
    console.log('rank draft ok');
  }

  const makeAnswer = (q, i) => {
    if (q.type === 'rank') {
      const order = q.items.map((_, k) => k).reverse();
      return { order };
    }
    return i % 11 === 0 ? { choice: 'E', text: '自定义' + i } : { choice: 'ABCD'[i % 4] };
  };
  const makeGuess = (q, i) => {
    if (q.type === 'rank') return { pick: i % q.items.length };
    return { choice: 'ABCD'[i % 4] };
  };

  aPlay.questions.forEach((q, i) => A.send({ type: 'answer', index: i, ...makeAnswer(q, i) }));

  // 答完但未确认：不应进入下一阶段
  const answeredA = await A.until((m) => m.type === 'state' && m.you.answered === 30);
  assert.strictEqual(answeredA.phase, 'phase1', '答完未确认时不应自动进入下一阶段');
  assert.strictEqual(answeredA.you.phase1Done, false);

  A.send({ type: 'submit' });
  const submittedA = await A.until((m) => m.type === 'state' && m.you.phase1Done);
  assert.strictEqual(submittedA.phase, 'phase1', '只有一方确认不应进入下一阶段');

  // 已确认后不能再改答案
  A.send({ type: 'answer', index: 0, choice: 'A' });
  const reject = await A.until((m) => m.type === 'error');
  assert.ok(/已提交/.test(reject.message), '提交后应拒绝修改答案');

  bPlay.questions.forEach((q, i) => B.send({ type: 'answer', index: i, ...makeAnswer(q, i + 3) }));
  B.send({ type: 'submit' });

  const aReveal = await A.until((m) => m.type === 'state' && m.phase === 'reveal');
  await B.until((m) => m.type === 'state' && m.phase === 'reveal');
  assert.strictEqual(aReveal.you.answered, 30);
  console.log('phase1 answers recorded');

  A.send({ type: 'visibility', hidden: [1, 2] });
  B.send({ type: 'visibility', hidden: [] });

  const aGuess = await A.until((m) => m.type === 'state' && m.phase === 'phase2');
  const bGuess = await B.until((m) => m.type === 'state' && m.phase === 'phase2');
  assert.strictEqual(aGuess.partnerQuestions.length, 50);
  assert.strictEqual(bGuess.partnerQuestions.length, 30);
  assert.ok(!('answer' in aGuess.partnerQuestions[0]), '猜题阶段不应带答案');
  console.log('phase2 ok');

  // A 猜 B 的 50 题，B 猜 A 的 30 题
  aGuess.partnerQuestions.forEach((q, i) => A.send({ type: 'guess', index: i, ...makeGuess(q, i) }));
  bGuess.partnerQuestions.forEach((q, i) => B.send({ type: 'guess', index: i, ...makeGuess(q, i) }));

  const aRes = await A.until((m) => m.type === 'state' && m.phase === 'results');
  const bRes = await B.until((m) => m.type === 'state' && m.phase === 'results');

  const ra = aRes.result;
  const rb = bRes.result;
  assert.ok(ra && rb, '双方都应收到结果');
  assert.strictEqual(ra.overall.total, rb.overall.total, '双方总分母必须一致');
  assert.strictEqual(ra.overall.correct, rb.overall.correct, '双方分子必须一致');
  assert.ok(ra.overall.total > 0);
  assert.ok(ra.overall.excluded > 0, '应有被排除的 E 题');

  // A 隐藏了第 1、2 题，B 视角里应看到 hidden
  const hiddenForB = rb.theirs.filter((x) => x.hidden).length;
  assert.strictEqual(hiddenForB, 2, 'B 应看到 A 隐藏的 2 题');
  const revealedForA = ra.mine.filter((x) => x.hidden).length;
  assert.strictEqual(revealedForA, 0, '自己的题不显示隐藏');

  const boardsA = ra.boards.map((b) => b.board).sort();
  assert.deepStrictEqual(boardsA, ['亲密关系', '内核三观', '成长来处', '生活切片', '未来蓝图'].sort());

  console.log('results ok:', ra.overall, '| boards:', ra.boards.length);

  // 重连测试
  A.close();
  await new Promise((r) => setTimeout(r, 200));
  const A2 = client();
  await A2.open();
  A2.send({ type: 'rejoin', code, token: joinedA.token });
  const back = await A2.until((m) => m.type === 'state');
  assert.strictEqual(back.phase, 'results');
  assert.ok(back.result, '重连后应恢复结果');
  assert.strictEqual(back.you.phase1Done, true, '提交状态应随房间保留');
  assert.strictEqual(back.you.stashed, true, '提交后的答案快照应保留');
  console.log('rejoin ok');

  // 再来一局：需要双方都点
  A2.send({ type: 'rematch' });
  const pending = await A2.until((m) => m.type === 'state' && m.rematch && m.rematch.you);
  assert.strictEqual(pending.phase, 'results', '单方点再来一局不应立刻重开');
  assert.strictEqual(pending.rematch.partner, false);

  B.send({ type: 'rematch' });
  const freshA = await A2.until((m) => m.type === 'state' && m.phase === 'setup');
  await B.until((m) => m.type === 'state' && m.phase === 'setup');
  assert.strictEqual(freshA.you.submitted, false, '重开后应回到选板块');
  assert.deepStrictEqual(freshA.you.boards, []);
  assert.strictEqual(freshA.questions, undefined, '重开后旧题应清空');
  assert.strictEqual(freshA.rematch.you, false);
  assert.strictEqual(freshA.you.answered, 0);
  console.log('rematch ok');

  // 第二局：同一房间不应抽到第一局出现过的题
  A2.send({ type: 'select', mode: 'simple', boards: ['内核三观', '生活切片'] });
  B.send({ type: 'select', mode: 'detail', boards: ['亲密关系', '成长来处', '未来蓝图'] });
  const aRound2 = await A2.until((m) => m.type === 'state' && m.phase === 'phase1' && m.questions && m.questions.length);
  const bRound2 = await B.until((m) => m.type === 'state' && m.phase === 'phase1' && m.questions && m.questions.length);
  const ids1 = new Set(aPlay.questions.map((q) => q.id));
  const bids1 = new Set(bPlay.questions.map((q) => q.id));
  assert.strictEqual(aRound2.questions.filter((q) => ids1.has(q.id)).length, 0, 'A 第二局不应重复第一局的题');
  assert.strictEqual(bRound2.questions.filter((q) => bids1.has(q.id)).length, 0, 'B 第二局不应重复第一局的题');
  assert.ok(aRound2.drawnCount > 0, '房间应记录已抽过的题');
  console.log('no-repeat ok');

  // 退出房间：对方收到结束通知
  A2.send({ type: 'leave' });
  const ended = await B.until((m) => m.type === 'ended');
  assert.ok(ended.message, '对方应收到房间结束通知');
  console.log('leave ok');

  A2.close();
  B.close();
  console.log('ALL PASS');
}

main().then(() => process.exit(0)).catch((err) => {
  console.error('FAIL', err);
  process.exit(1);
});

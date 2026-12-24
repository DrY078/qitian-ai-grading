// test.mjs — 本地单元测试（node:test，零依赖）：node tools\test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseYaml, parsePageText, parseProg, judgeAdvance, parseCsvLine, summarize, localDate } from './lib.mjs';

test('parseYaml：嵌套键值/列表/注释/引号', () => {
  const y = parseYaml(`
platform:
  loginUrl: https://office.7net.cc/   # 登录入口
accounts:
  - id: A               # 线名
    port: 9225
    username: "张三"
  - id: B
    port: 9223
exam:
  groupOrder:
    - "一.11-12"
    - "一.13"
`);
  assert.equal(y.platform.loginUrl, 'https://office.7net.cc/');
  assert.equal(y.accounts.length, 2);
  assert.equal(y.accounts[0].id, 'A');
  assert.equal(y.accounts[0].port, 9225);
  assert.equal(y.accounts[0].username, '张三');
  assert.deepEqual(y.exam.groupOrder, ['一.11-12', '一.13']);
});

test('parseYaml：键后直接跟注释按空值处理', () => {
  const y = parseYaml('a:   # 注释\n  - x\n');
  assert.deepEqual(y.a, ['x']);
});

test('parsePageText：判分页文本提取 examId/进度/完成态', () => {
  const p = parsePageText('第 12 份\n试题ID: 12345\n当前进度 12/100/462');
  assert.equal(p.examId, '12345');
  assert.equal(p.prog, '12/100/462');
  assert.equal(p.marking, true);
  assert.equal(p.finished, false);
});

test('parsePageText：组末完成页识别', () => {
  const p = parsePageText('恭喜，已完成当前考试科目全部题组评阅任务');
  assert.equal(p.finished, true);
  assert.equal(p.examId, '');
});

test('parsePageText：登录页无 examId', () => {
  const p = parsePageText('账号登录\n组织代码\n密码');
  assert.equal(p.examId, '');
  assert.equal(p.marking, false);
});

test('parseCsvLine：带引号备注', () => {
  const r = parseCsvLine('2026-12-25T00:40:00.000Z,A-001,7,1/50->2/50,"看不清"');
  assert.equal(r.tag, 'A-001');
  assert.equal(r.score, 7);
  assert.equal(r.note, '看不清');
  const r2 = parseCsvLine('x,y,z');
  assert.equal(r2, null);
});

test('summarize：去重/均分/分布/满分卷/问题卷', () => {
  const rows = [
    { tag: 'A-001', score: 7, note: '', group: '一.13' },
    { tag: 'A-002', score: 10, note: '', group: '一.13' },
    { tag: 'A-002', score: 8, note: '复核改分', group: '一.13' },  // 重复 tag，取最后一条
    { tag: 'A-003', score: 0, note: '看不清', group: '一.13' },
  ];
  const s = summarize(rows, [{ id: '一.13', fullScore: 10 }]);
  assert.equal(s.rows.length, 3);                  // A-002 去重后剩 3 条
  const g = s.perGroup.find(x => x.group === '一.13');
  assert.equal(g.count, 3);
  assert.equal(g.full, 10);
  assert.equal(g.fullFromConfig, true);
  assert.equal(g.fullCount, 0);                    // 去重后没人拿 10 分
  assert.equal(g.zero, 1);                         // A-003
  assert.equal(g.avg.toFixed(2), '5.00');          // (7+8+0)/3
  assert.equal(s.disputes.length, 2);              // 复核改分 + 看不清
});

test('summarize：无配置时满分取组内最高并标注兜底', () => {
  const s = summarize([{ tag: 'B-001', score: 7, note: '', group: '一.14' }], []);
  const g = s.perGroup[0];
  assert.equal(g.full, 7);
  assert.equal(g.fullFromConfig, false);
});

test('parseProg：本账号已阅/配额/剩余', () => {
  assert.deepEqual(parseProg('50/92/462'), { self: 50, quota: 92, remain: 462, raw: '50/92/462' });
  assert.ok(Number.isNaN(parseProg('').self));
});

test('judgeAdvance：已阅数+1且换卷才算成功', () => {
  assert.equal(judgeAdvance('49/92/462', '50/92/461', '111', '222', false), 'ok');
  // 换了卷但本账号已阅数没 +1：不是本次入的账（别人批完导致换卷）
  assert.equal(judgeAdvance('49/92/462', '49/92/460', '111', '222', false), 'fail');
  // 出现完成页、读不到数字和 examId → 需要服务端回查
  assert.equal(judgeAdvance('49/92/462', '', '111', '', true), 'need-server-check');
  // 没换卷 → 失败
  assert.equal(judgeAdvance('49/92/462', '50/92/462', '111', '111', false), 'fail');
  // 组末换到下一题组：进度重置 149→0 → 需要服务端回查
  assert.equal(judgeAdvance('149/149/10', '0/92/462', '111', '222', false), 'need-server-check');
  // 出现「当前任务已完成」但 examId 没变 → 需要服务端回查
  assert.equal(judgeAdvance('10/50/100', '10/50/100', '111', '111', true), 'need-server-check');
});

test('parsePageText：当前任务已完成 文案识别为完成态', () => {
  assert.equal(parsePageText('当前任务已完成！').finished, true);
});

test('localDate：YYYY-MM-DD 格式', () => {
  assert.match(localDate(), /^\d{4}-\d{2}-\d{2}$/);
});

console.log('ALL TESTS DONE');

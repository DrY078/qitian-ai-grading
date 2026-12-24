// yj.mjs — 七天网络阅卷核心工具（CDP via Edge remote-debugging）
// 用法：
//   node tools\yj.mjs state                      # 读当前阅卷页状态
//   node tools\yj.mjs lines                      # 列出各线账号（不打印密码）
//   node tools\yj.mjs grab <tag>                 # 抓当前卷原图（examId 校验）→ data/shots/<tag>.jpg + .json
//   node tools\yj.mjs submit <tag> <分> "备注"    # 判分提交；必须先 grab 过该 tag；进度+1 且换卷（以 reload 后为准）
//   node tools\yj.mjs submit <tag> <分> "备注" --api   # 直连 SaveReview 接口（新版界面最稳）
//   node tools\yj.mjs group <题组>                # 把当前窗口切到指定题组（改写 URL 的 tz/th 参数）
//   node tools\yj.mjs enter                      # 重进阅卷页（reload + 等待出卷）
//   node tools\yj.mjs shot <tag>                 # 整页截图（仅取证，不用于判分）
//   node tools\yj.mjs verify [<tag>]             # 核对最后一条记录与平台当前状态
// 环境变量覆盖：YJ_PORT / YJ_LINE / YJ_GROUP / YJ_LOG / YJ_FLAGS / YJ_SHOTS
// 要求：Node.js ≥ 22（全局 WebSocket / fetch）

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseYaml, parsePageText, parseProg, judgeAdvance } from './lib.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));

function loadConfig(name) {
  const p = path.join(ROOT, 'config', name);
  const pEx = path.join(ROOT, 'config', name.replace('.yaml', '.example.yaml'));
  const f = fs.existsSync(p) ? p : pEx;
  if (!fs.existsSync(f)) return {};
  return parseYaml(fs.readFileSync(f, 'utf8'));
}

const cfgAccounts = loadConfig('accounts.yaml');
const cfgExam = loadConfig('exam.yaml');
const cfgSettings = loadConfig('settings.yaml');
const PLATFORM = cfgAccounts.platform || {};
const accounts = cfgAccounts.accounts || [];
const exam = cfgExam.exam || {};
const groups = exam.groups || [];
const groupOrder = exam.groupOrder || groups.map(g => g.id);
const settings = cfgSettings || {};
const params = { sampleSize: 20, batchSize: 50, relayWaitMinutes: 1, submitTimeoutMs: 30000, ...(settings.params || {}) };
const paths = { workDir: './data', rubric: 'config/rubric.md', ...(settings.paths || {}) };
const workDir = path.resolve(ROOT, paths.workDir);
const SHOTS = path.resolve(ROOT, process.env.YJ_SHOTS || path.join(workDir, 'shots'));
const SCORES = path.resolve(ROOT, process.env.YJ_SCORES || path.join(workDir, 'scores'));
fs.mkdirSync(SHOTS, { recursive: true });
fs.mkdirSync(SCORES, { recursive: true });

// 线与账号的绑定：线跟「人」走，不跟端口走。
// 优先级：YJ_LINE > URL 里的 teacherGuid > 页面上的账号姓名 > 端口映射。
function resolveLine(port, state) {
  if (process.env.YJ_LINE) return process.env.YJ_LINE;
  if (state && state.teacherGuid) {
    const a = accounts.find(x => x.teacherGuid && String(x.teacherGuid) === String(state.teacherGuid));
    if (a) return a.id;
  }
  if (state && state.raw) {
    for (const a of accounts) {
      const name = String(a.username || '').trim();
      if (name && !/账号/.test(name) && state.raw.includes(name)) return a.id;
    }
  }
  const a = accounts.find(x => String(x.port) === String(port));
  return a ? a.id : 'X';
}

// ---------------- CDP 客户端 ----------------
async function cdp(port) {
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const pg = list.find(t => t.type === 'page' && t.url.includes('7net')) || list.find(t => t.type === 'page');
  if (!pg) throw new Error(`端口 ${port} 没有可用页面（Edge 窗口没开或没登录？）`);
  const ws = new WebSocket(pg.webSocketDebuggerUrl);
  let id = 0; const pend = new Map(); const listeners = [];
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); }
    for (const f of listeners) f(m);
  };
  const send = (method, p = {}) => new Promise((res, rej) => {
    const i = ++id; pend.set(i, m => m.error ? rej(new Error(method + ': ' + JSON.stringify(m.error))) : res(m.result));
    ws.send(JSON.stringify({ id: i, method, params: p }));
  });
  const ev = async expr => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error('EVAL: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result?.value;
  };
  return { ws, send, ev, url: pg.url, on: fn => listeners.push(fn) };
}

async function pageState(c) {
  const raw = await c.ev(`document.body.innerText`);
  const url = await c.ev(`location.href`);
  const p = parsePageText(raw);
  const hash = (url || '').split('#')[1] || '';
  const qs = new URLSearchParams(hash.split('?')[1] || '');
  let tz = qs.get('tz') || '';
  if (!tz) { try { tz = new URL(url).searchParams.get('th') || ''; } catch { /* 非标准 URL */ } }
  return {
    ...p,
    url, host: (url || '').replace(/^https?:\/\//, '').split('/')[0],
    isNew: /yj5/.test(url || ''),
    tz,
    examGuid: qs.get('examGuid') || '',
    teacherGuid: qs.get('teacherGuid') || '',
  };
}

// ---------------- 各子命令 ----------------
const action = process.argv[2];
const args = process.argv.slice(3);
const flagApi = args.includes('--api');

function pickLine(port, state) {
  return resolveLine(port, state);
}

function resolveGroup(state, lineId) {
  if (process.env.YJ_GROUP) return process.env.YJ_GROUP;
  if (state.tz) return state.tz;
  const acct = accounts.find(a => a.id === lineId);
  if (acct && acct.defaultGroup) return acct.defaultGroup;
  return groupOrder[0] || '';
}

function groupConf(group) {
  return groups.find(g => g.id === group) || { id: group, fullScore: 0, scoreStep: 1 };
}

async function doState() {
  const port = process.env.YJ_PORT || (accounts[0] && accounts[0].port) || '9225';
  const c = await cdp(port);
  const s = await pageState(c);
  const lineId = pickLine(port, s);
  const group = resolveGroup(s, lineId);
  const gc = groupConf(group);
  console.log(JSON.stringify({
    line: lineId, port, group, fullScore: gc.fullScore, scoreStep: gc.scoreStep,
    ...s,
  }, null, 2));
  c.ws.close();
}

async function doLines() {
  for (const a of accounts) {
    console.log(`${a.id}\t端口 ${a.port}\t账号 ${a.username || '(未填)'}\t题组 ${a.defaultGroup || '(默认顺序)'}`);
  }
  if (!accounts.length) console.log('config/accounts.yaml 还没有账号，请先填写');
}

async function doShot(tag) {
  const port = process.env.YJ_PORT || (accounts[0] && accounts[0].port) || '9225';
  const c = await cdp(port);
  const shot = await c.send('Page.captureScreenshot', { format: 'png' });
  const out = path.join(SHOTS, `${tag}.png`);
  fs.writeFileSync(out, Buffer.from(shot.data, 'base64'));
  console.log('SHOT', JSON.stringify({ tag, file: out, note: '仅取证截图，判分请用 grab 的原图' }));
  c.ws.close();
}

async function doGrab(tag) {
  const port = process.env.YJ_PORT || (accounts[0] && accounts[0].port) || '9225';
  const c = await cdp(port);
  const before = await pageState(c);
  if (!before.examId) { console.error('NOT_MARKING', JSON.stringify(before)); c.ws.close(); process.exit(1); }
  const lineId = pickLine(port, before);
  const group = resolveGroup(before, lineId);
  const meta = { tag, ts: new Date().toISOString(), line: lineId, group, examId: before.examId, prog: before.prog, source: '', url: '', bytes: 0 };
  const fail = (reason) => {
    meta.reason = reason;
    fs.writeFileSync(path.join(SHOTS, `${tag}.missing.json`), JSON.stringify(meta, null, 2));
    console.error('GRAB_FAIL 缺图·待核：' + reason + '（已写 ' + tag + '.missing.json，不判分、不写 0）');
    c.ws.close(); process.exit(1);
  };

  // 路径一（新版）：ReviewData 接口取当前卷原图，itemId 必须 == 页面试题ID
  if (before.isNew) {
    if (!before.examGuid) return fail('新版界面拿不到 examGuid，无法从 ReviewData 取原图');
    try {
      const cookies = (await c.send('Network.getAllCookies')).cookies.filter(x => x.domain.includes('7net.cc'));
      const ck = [...new Map(cookies.map(x => [x.name, x.value])).entries()].map(([n, v]) => `${n}=${v}`).join('; ');
      const qs = new URLSearchParams((before.url.split('#')[1] || '').split('?')[1] || '');
      let found = null;
      for (const start of [0, 1, 2, 3]) {
        const q = new URLSearchParams(qs); q.set('direction', '1'); q.set('start', String(start)); q.set('length', '1'); q.set('reviewMode', '0');
        const r = await fetch('https://yj5.7net.cc/yj-api/Review/ReviewData?' + q, { headers: { Cookie: ck, 'User-Agent': 'Mozilla/5.0' } });
        const j = await r.json();
        const it = j?.data?.list?.[0];
        if (it && String(it.id) === String(before.examId)) { found = it; break; }
      }
      if (!found) return fail('ReviewData 里找不到当前 examId ' + before.examId);
      const imgUrl = found.image?.url2 || found.image?.url;
      if (!imgUrl) return fail('当前卷没有图片地址');
      const r = await fetch(imgUrl, { headers: { 'User-Agent': 'Mozilla/5.0' } });
      if (!r.ok) return fail('图片下载 HTTP ' + r.status);
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length < 500) return fail('图片太小，疑似占位图');
      const out = path.join(SHOTS, `${tag}.jpg`);
      fs.writeFileSync(out, buf);
      meta.source = 'reviewdata'; meta.url = imgUrl; meta.bytes = buf.length; meta.itemId = found.id;
      meta.sha256 = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
      fs.writeFileSync(path.join(SHOTS, `${tag}.json`), JSON.stringify(meta, null, 2));
      console.log('OK', JSON.stringify(meta));
      c.ws.close(); return;
    } catch (e) { return fail('ReviewData 抓图异常：' + e.message); }
  }

  // 旧版界面（yj.7net.cc）：性能记录里的「最后一张 yjimage」可能来自预加载的下一份卷，
  // 且没有任何字段能校验它属于当前 examId —— 已禁用该路径，按缺图处理。
  return fail('旧版界面抓图无法校验当前卷（会抓到预加载的下一份），已禁用；请用新版界面(yj5.7net.cc)抓图');
}

// 关掉页面上的确认弹窗（组末「当前任务已完成…是否继续评阅？」等）
async function dismissDialogs(c) {
  try {
    await c.ev(`(()=>{
      const btns=[...document.querySelectorAll('button, a.layui-layer-btn0, .layui-layer-btn a')];
      const hit=btns.find(b=>/继续|确认|确定|下一题组/.test(b.innerText||''));
      if(hit){hit.click();return 'clicked:'+hit.innerText.trim();}
      return 'none';
    })()`);
  } catch { /* 页面无弹窗则忽略 */ }
}

// 服务端回查：本卷是否已被消费（从本账号该题组队列消失）
// 返回 true=已出队 / false=仍在队列 / null=回查不可用（接口异常、登录失效等，绝不能当成功）
async function serverConsumed(c, before) {
  if (!before.isNew || !before.examGuid) return null;   // 旧版/缺 examGuid 无法回查
  try {
    const cookies = (await c.send('Network.getAllCookies')).cookies.filter(x => x.domain.includes('7net.cc'));
    const ck = [...new Map(cookies.map(x => [x.name, x.value])).entries()].map(([n, v]) => `${n}=${v}`).join('; ');
    const qs = new URLSearchParams((before.url.split('#')[1] || '').split('?')[1] || '');
    for (const start of [0, 1, 2, 3]) {
      const q = new URLSearchParams(qs); q.set('direction', '1'); q.set('start', String(start)); q.set('length', '1'); q.set('reviewMode', '0');
      const r = await fetch('https://yj5.7net.cc/yj-api/Review/ReviewData?' + q, { headers: { Cookie: ck, 'User-Agent': 'Mozilla/5.0' } });
      if (!r.ok) return null;
      const j = await r.json();
      if (!j || (j.status !== undefined && Number(j.status) !== 200)) return null;
      if (!j.data || !Array.isArray(j.data.list)) return null;
      const it = j.data.list[0];
      if (it && String(it.id) === String(before.examId)) return false;   // 还在队列里：没入账
    }
    return true;   // 队列里找不到本卷：已消费
  } catch { return null; }
}

async function doSubmit(tag, score, note) {
  const port = process.env.YJ_PORT || (accounts[0] && accounts[0].port) || '9225';
  const c = await cdp(port);
  const before = await pageState(c);
  if (!before.examId) { console.error('NOT_MARKING', JSON.stringify(before)); c.ws.close(); process.exit(1); }
  const lineId = pickLine(port, before);
  const group = resolveGroup(before, lineId);
  const gc = groupConf(group);
  if (!(score >= 0 && score <= gc.fullScore && score % gc.scoreStep === 0)) {
    console.error(`SCORE_RANGE ${score} 不在 [0,${gc.fullScore}] 或不是步长 ${gc.scoreStep} 的整数倍（题组 ${group}）`);
    c.ws.close(); process.exit(2);
  }
  const logFile = process.env.YJ_LOG || path.join(SCORES, `scores-${lineId}-${group}.csv`);
  const flagFile = process.env.YJ_FLAGS || path.join(SCORES, `flags-${lineId}-${group}.jsonl`);
  const stamp = new Date().toISOString();

  // 安全校验 1：必须先 grab 过该 tag，且页面当前卷与 grab 记录是同一份（防重复执行/抓错卷）
  const metaFile = path.join(SHOTS, `${tag}.json`);
  if (!fs.existsSync(metaFile)) {
    console.error(`NO_GRAB_RECORD 找不到 ${tag}.json：必须先 node tools\\yj.mjs grab ${tag}，再 submit，保证分数落在同一份卷上。`);
    c.ws.close(); process.exit(6);
  }
  let meta = null;
  try { meta = JSON.parse(fs.readFileSync(metaFile, 'utf8')); } catch {}
  if (!meta || !meta.examId) {
    console.error('BAD_GRAB_RECORD ' + tag + '.json 无 examId，请重新 grab。');
    c.ws.close(); process.exit(6);
  }
  if (String(meta.examId) !== String(before.examId)) {
    console.error(`EXAM_MISMATCH 页面当前卷(${before.examId})与 grab 记录(${meta.examId})不一致：可能已提交过或抓错卷。请重新 grab ${tag} 后再 submit。`);
    c.ws.close(); process.exit(6);
  }
  // 安全校验 2：该 tag 已在 flags 里提交过则拒绝重复提交
  if (fs.existsSync(flagFile)) {
    const done = fs.readFileSync(flagFile, 'utf8').split(/\r?\n/).filter(Boolean).some(l => {
      try { return JSON.parse(l).tag === tag; } catch { return false; }
    });
    if (done) {
      console.error('ALREADY_SUBMITTED ' + tag + ' 已在 flags 中提交过，拒绝重复提交。');
      c.ws.close(); process.exit(7);
    }
  }

  // 提交后一律 reload，以服务端渲染后的页面状态为准（不信任提交瞬间的瞬时状态）
  const waitAdvance = async () => {
    await sleep(1500);
    await c.send('Page.reload', { ignoreCache: false });
    await sleep(12000);
    await dismissDialogs(c);          // 组末弹窗「是否继续评阅？」点继续
    await sleep(1500);
    let after = await pageState(c);
    for (let i = 0; i < 12; i++) {
      const verdict = judgeAdvance(before.prog, after.prog, before.examId, after.examId, after.finished);
      const bSelf = parseProg(before.prog).self;
      const aSelf = parseProg(after.prog).self;
      const reset = Number.isFinite(bSelf) && Number.isFinite(aSelf) && aSelf < bSelf;
      // 只在「确认成功」或「完成页 / 进度重置」时停；页面还在加载（无 examId 且无完成提示）继续等
      if (verdict === 'ok' || (verdict === 'need-server-check' && (after.finished || reset))) break;
      await sleep(1500);
      await dismissDialogs(c);
      after = await pageState(c);
    }
    return after;
  };

  let after;
  if (flagApi && before.isNew) {
    // ---- 直连 SaveReview（新版，最稳）----
    const cookies = (await c.send('Network.getAllCookies')).cookies.filter(x => x.domain.includes('7net.cc'));
    const ck = [...new Map(cookies.map(x => [x.name, x.value])).entries()].map(([n, v]) => `${n}=${v}`).join('; ');
    const qs = new URLSearchParams((before.url.split('#')[1] || '').split('?')[1] || '');
    let item = null;
    for (const start of [0, 1, 2, 3]) {
      const q = new URLSearchParams(qs); q.set('direction', '1'); q.set('start', String(start)); q.set('length', '1'); q.set('reviewMode', '0');
      const r = await fetch('https://yj5.7net.cc/yj-api/Review/ReviewData?' + q, { headers: { Cookie: ck, 'User-Agent': 'Mozilla/5.0' } });
      const j = await r.json(); const it = j?.data?.list?.[0];
      if (it && String(it.id) === String(before.examId)) { item = it; break; }
    }
    if (!item) { console.error('CURRENT_ITEM_NOT_FOUND'); c.ws.close(); process.exit(3); }
    const body = {
      examGuid: qs.get('examGuid'), km: qs.get('km'), ru: qs.get('ru'), selfyj: qs.get('selfyj') || '0',
      tz: qs.get('tz'), yjType: qs.get('yjType') || '0', teacherGuid: qs.get('teacherGuid'), duration: 30,
      regionGuid: item.guid, responseGuid: item.responseGuid, reviewMode: 0, scoreXTF: '[]', tags: [], scores: [score],
      remarkpoint: JSON.stringify({ version: '5.3.0', scores: [], objects: [], scoreType: '评分板', scoreStepAdd: true }),
      id: Number(item.id),
    };
    const r = await fetch('https://yj5.7net.cc/yj-api/Review/SaveReview', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: ck, 'User-Agent': 'Mozilla/5.0' },
      body: JSON.stringify(body),
    });
    const text = await r.text();
    console.log('SAVE', r.status, text.slice(0, 300));
    if (!r.ok) { console.error('SAVE_HTTP_' + r.status); c.ws.close(); process.exit(4); }
    let j; try { j = JSON.parse(text); } catch { console.error('SAVE_NON_JSON'); c.ws.close(); process.exit(4); }
    if (j.status && Number(j.status) !== 200) { console.error('SAVE_STATUS_' + j.status); c.ws.close(); process.exit(4); }
    after = await waitAdvance();
  } else if (before.isNew) {
    // ---- 新版 UI：设输入框 → 等按钮可用 → 点击 → 监听 SaveReview 响应 ----
    const setres = await c.ev(`(()=>{
      const i=document.querySelector('input[id^="inputScoreRef_"]');
      if(!i) return 'no input';
      const setter=Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set;
      setter.call(i, ${JSON.stringify(String(score))});
      i.dispatchEvent(new Event('input',{bubbles:true}));
      i.dispatchEvent(new Event('change',{bubbles:true}));
      return i.value;
    })()`);
    console.log('SET', setres);
    if (String(setres).trim() !== String(score)) { console.error('SUBMIT_INPUT_MISMATCH 输入框回读值=' + setres + ' 目标=' + score); c.ws.close(); process.exit(3); }
    await sleep(900);
    let btn = await c.ev(`(()=>{let b=document.querySelector('button.saveScoreBtn');return b?{disabled:b.disabled,visible:b.offsetParent!==null}:null})()`);
    let waited = 0;
    while (btn && btn.disabled && waited < 25000) { await sleep(500); waited += 500; btn = await c.ev(`(()=>{let b=document.querySelector('button.saveScoreBtn');return b?{disabled:b.disabled,visible:b.offsetParent!==null}:null})()`); }
    if (!btn || btn.disabled) { console.error('SUBMIT_BTN_DISABLED', JSON.stringify(btn)); c.ws.close(); process.exit(3); }
    let saveSeen = false;
    c.on(m => { if (m.method === 'Network.responseReceived' && /\/Review\/SaveReview(\?|$)/.test(m.params.response.url)) saveSeen = true; });
    await c.send('Network.enable');
    await c.ev(`(()=>{const b=document.querySelector('button.saveScoreBtn'); if(!b) return 'no btn'; b.click(); return 'clicked';})()`);
    const t0 = Date.now();
    while (Date.now() - t0 < params.submitTimeoutMs && !saveSeen) await sleep(300);
    if (!saveSeen) { console.error('NO_SAVE_RESPONSE'); c.ws.close(); process.exit(4); }
    after = await waitAdvance();
  } else {
    // ---- 旧版 UI：#tbs1 设值 → 点 #subfen ----
    const setres = await c.ev(`(()=>{
      const i=document.querySelector('#tbs1');
      if(!i) return 'no #tbs1';
      const setter=Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set;
      setter.call(i, ${JSON.stringify(String(score))});
      i.dispatchEvent(new Event('input',{bubbles:true}));
      i.dispatchEvent(new Event('change',{bubbles:true}));
      return i.value;
    })()`);
    console.log('SET', setres);
    if (String(setres).trim() !== String(score)) { console.error('SUBMIT_INPUT_MISMATCH 输入框回读值=' + setres + ' 目标=' + score); c.ws.close(); process.exit(3); }
    await sleep(800);
    await c.ev(`(()=>{const b=document.querySelector('#subfen'); if(!b) return 'no btn'; b.click(); return 'clicked';})()`);
    after = await waitAdvance();
  }

  // 质量守则：reload 后以「本账号已阅数 +1 且换卷」为准；任何不明确态（完成页/换组/进度重置/未推进）都回查服务端队列
  const verdict = judgeAdvance(before.prog, after.prog, before.examId, after.examId, after.finished);
  let ok = verdict === 'ok';
  let serverNote = '';
  if (!ok) {
    const consumed = await serverConsumed(c, before);
    if (consumed === true) { ok = true; serverNote = '（服务端回查：本卷已出队）'; }
    else serverNote = `（服务端回查：${consumed === null ? '无法回查' : '本卷仍在队列，未入账'}）`;
  }
  console.log('AFTER', JSON.stringify({ before: { examId: before.examId, prog: before.prog }, after: { examId: after.examId, prog: after.prog, finished: after.finished }, verdict, serverNote }));
  if (!ok) {
    console.error('VERIFY_FAILED reload 后未确认入账：本账号已阅数需 +1 且换卷' + serverNote + '。确认没进才重试一次。本次未写记录。');
    c.ws.close(); process.exit(5);
  }
  const bProg = parseProg(before.prog);
  const aProg = after.finished ? { self: '完成' } : parseProg(after.prog);
  const noteSafe = (note || '').replace(/"/g, '""');
  fs.appendFileSync(logFile, `${stamp},${tag},${score},${before.prog}->${after.finished ? '完成' : after.prog},"${noteSafe}"\n`);
  fs.appendFileSync(flagFile, JSON.stringify({ tag, score, note: note || '', examId: before.examId, nextExamId: after.examId, selfBefore: bProg.self, selfAfter: aProg.self, finished: !!after.finished, serverNote: serverNote.trim(), ts: stamp }) + '\n');
  console.log('SUCCESS', JSON.stringify({ tag, score, examId: before.examId, nextExamId: after.examId, prog: before.prog + '->' + (after.finished ? '完成' : after.prog), log: path.basename(logFile) }));
  c.ws.close();
}

async function doGroup(tz) {
  const port = process.env.YJ_PORT || (accounts[0] && accounts[0].port) || '9225';
  const c = await cdp(port);
  const before = await pageState(c);
  let newUrl;
  if (before.isNew) {
    // 新版：hash 路由 #/marking?...&tz=...，改写 tz 后导航
    const base = before.url.split('#')[0];
    const hash = before.url.split('#')[1] || '/marking';
    const [hpath, hquery = ''] = hash.split('?');
    const qs = new URLSearchParams(hquery);
    qs.set('tz', tz);
    newUrl = `${base}#${hpath}?${qs.toString()}`;
  } else {
    // 旧版：query 参数 th=
    const u = new URL(before.url);
    u.searchParams.set('th', tz);
    newUrl = u.toString();
  }
  console.log('NAV', newUrl);
  await c.ev(`location.replace(${JSON.stringify(newUrl)})`);
  let st = before;
  for (let i = 0; i < 20; i++) {
    await sleep(1500);
    st = await pageState(c);
    if (st.tz === tz && (st.examId || st.finished)) break;
  }
  console.log(JSON.stringify({ group: tz, ...st }, null, 2));
  c.ws.close();
  if (st.tz !== tz) { console.error(`GROUP_MISMATCH 目标题组 ${tz}，当前 URL 题组 ${st.tz || '(空)'}`); process.exit(1); }
  if (!st.examId && !st.finished) process.exit(1);
}

async function doEnter() {
  const port = process.env.YJ_PORT || (accounts[0] && accounts[0].port) || '9225';
  const c = await cdp(port);
  await c.send('Page.reload', { ignoreCache: false });
  await sleep(3000);
  await dismissDialogs(c);
  let st = await pageState(c);
  for (let i = 0; i < 20; i++) {
    if (st.examId || st.finished) break;
    await sleep(1500);
    await dismissDialogs(c);
    st = await pageState(c);
  }
  console.log(JSON.stringify(st, null, 2));
  c.ws.close();
  if (!st.examId && !st.finished) process.exit(1);
}

// 离线试评（模式 B）：只从 ReviewData 拉取 N 份卷面图到本地，不提交、不动平台队列。
// 用法：offline <起始序号> <份数>
// 产出：shots/off-<序号>.jpg + .json、data/round1/offline-manifest.csv
async function doOffline(startIdx, count) {
  const port = process.env.YJ_PORT || (accounts[0] && accounts[0].port) || '9225';
  const c = await cdp(port);
  const st = await pageState(c);
  if (!st.examGuid) { console.error('NO_EXAM_GUID 当前页面不在阅卷上下文，无法离线拉取（需要处于阅卷页）。'); c.ws.close(); process.exit(1); }
  const lineId = pickLine(port, st);
  const group = resolveGroup(st, lineId);
  const cookies = (await c.send('Network.getAllCookies')).cookies.filter(x => x.domain.includes('7net.cc'));
  const ck = [...new Map(cookies.map(x => [x.name, x.value])).entries()].map(([n, v]) => `${n}=${v}`).join('; ');
  const qs = new URLSearchParams((st.url.split('#')[1] || '').split('?')[1] || '');
  const roundDir = path.join(workDir, 'round1');
  fs.mkdirSync(roundDir, { recursive: true });
  // 每线一份清单，避免多账号同时试评互相覆盖
  const manifest = path.join(roundDir, `offline-manifest-${lineId}.csv`);
  fs.writeFileSync(manifest, 'tag,examId,image,bytes,sha256\n');
  let got = 0;
  for (let i = 0; i < count; i++) {
    const idx = Number(startIdx) + i;
    const q = new URLSearchParams(qs); q.set('direction', '1'); q.set('start', String(idx)); q.set('length', '1'); q.set('reviewMode', '0');
    const r = await fetch('https://yj5.7net.cc/yj-api/Review/ReviewData?' + q, { headers: { Cookie: ck, 'User-Agent': 'Mozilla/5.0' } });
    const j = await r.json();
    const it = j?.data?.list?.[0];
    if (!it) { console.log('OFFLINE_STOP 队列到第 ' + idx + ' 份就没有了，共取 ' + got + ' 份。'); break; }
    const imgUrl = it.image?.url2 || it.image?.url;
    if (!imgUrl) { console.log('OFFLINE_SKIP ' + idx + ' 无图片地址'); continue; }
    const ir = await fetch(imgUrl, { headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (!ir.ok) { console.log('OFFLINE_SKIP ' + idx + ' 下载失败 HTTP ' + ir.status); continue; }
    const buf = Buffer.from(await ir.arrayBuffer());
    if (buf.length < 500) { console.log('OFFLINE_SKIP ' + idx + ' 图片太小'); continue; }
    const tag = `off-${lineId}-${String(idx).padStart(3, '0')}`;
    const img = path.join(SHOTS, `${tag}.jpg`);
    fs.writeFileSync(img, buf);
    const sha = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
    fs.writeFileSync(path.join(SHOTS, `${tag}.json`), JSON.stringify({ tag, ts: new Date().toISOString(), line: lineId, group, examId: String(it.id), source: 'offline', url: imgUrl, bytes: buf.length, sha256: sha }, null, 2));
    fs.appendFileSync(manifest, `${tag},${it.id},${img},${buf.length},${sha}\n`);
    console.log('OFFLINE', JSON.stringify({ tag, examId: it.id, bytes: buf.length }));
    got++;
  }
  console.log('OFFLINE_DONE ' + got + ' 份已落盘。判分后把结果写入 data/round1/scores-试评.csv（格式见 AGENTS.md），不执行 submit。');
  c.ws.close();
  process.exit(got > 0 ? 0 : 1);
}

async function doVerify(tag) {
  const port = process.env.YJ_PORT || (accounts[0] && accounts[0].port) || '9225';
  const c = await cdp(port);
  const s = await pageState(c);
  const lineId = pickLine(port, s);
  const group = resolveGroup(s, lineId);
  const flagFile = process.env.YJ_FLAGS || path.join(SCORES, `flags-${lineId}-${group}.jsonl`);
  let last = null;
  if (fs.existsSync(flagFile)) {
    const rows = fs.readFileSync(flagFile, 'utf8').split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l));
    last = tag ? rows.filter(r => r.tag === tag).pop() : rows.pop();
  }
  console.log(JSON.stringify({ platform: { examId: s.examId, prog: s.prog, tz: s.tz, finished: s.finished }, lastRecord: last || null }, null, 2));
  c.ws.close();
}

switch (action) {
  case 'state': await doState(); break;
  case 'lines': await doLines(); break;
  case 'grab': if (!args[0]) { console.error('usage: grab <tag>'); process.exit(1); } await doGrab(args[0]); break;
  case 'shot': if (!args[0]) { console.error('usage: shot <tag>'); process.exit(1); } await doShot(args[0]); break;
  case 'group': if (!args[0]) { console.error('usage: group <题组>'); process.exit(1); } await doGroup(args[0]); break;
  case 'enter': await doEnter(); break;
  case 'offline': {
    const startIdx = Number(args[0]); const count = Number(args[1]);
    if (!Number.isFinite(startIdx) || !Number.isFinite(count) || count < 1) { console.error('usage: offline <起始序号> <份数>'); process.exit(1); }
    await doOffline(startIdx, count);
    break;
  }
  case 'submit': {
    const tag = args[0]; const score = Number(args[1]); const note = args.slice(2).filter(a => !a.startsWith('--')).join(' ');
    if (!tag || !Number.isFinite(score)) { console.error('usage: submit <tag> <分数> "备注" [--api]'); process.exit(1); }
    await doSubmit(tag, score, note);
    break;
  }
  case 'verify': await doVerify(args[0]); break;
  default:
    console.log(`yj.mjs — 七天网络阅卷工具
  state                读当前阅卷页状态（线/题组/examId/进度/完成态）
  lines                列出各线账号（不含密码）
  grab <tag>           抓当前卷原图（examId 校验）；失败=缺图·待核，退出码非 0
  shot <tag>           整页截图（仅取证，不用于判分）
  submit <tag> <分> "备注" [--api]   判分提交；要求先 grab 过该 tag；reload 后「本账号已阅数+1且换卷」才入账
  group <题组>          把当前窗口切到指定题组
  enter                重进阅卷页（reload + 等待出卷 + 点掉确认弹窗）
  offline <起序号> <份数>   离线试评（模式 B）：只拉卷面图到本地，不提交
  verify [<tag>]       核对最后一条记录与平台当前状态`);
}

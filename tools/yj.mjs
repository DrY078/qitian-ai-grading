// yj.mjs — 七天网络阅卷核心工具（CDP via Edge remote-debugging）
// 用法：
//   node tools\yj.mjs state                     # 读当前阅卷页状态
//   node tools\yj.mjs lines                     # 列出各线账号（不打印密码）
//   node tools\yj.mjs grab <tag>                # 抓当前卷图（examId 校验）→ data/shots/<tag>.jpg|.png|.json
//   node tools\yj.mjs submit <tag> <分> "备注"   # 判分提交（进度+1且换卷才记成功）
//   node tools\yj.mjs submit <tag> <分> "备注" --api   # 直接走 SaveReview 接口（新版界面最稳）
//   node tools\yj.mjs verify <tag>              # 核对最后一条记录与平台是否一致
// 环境变量覆盖：YJ_PORT / YJ_LINE / YJ_GROUP / YJ_LOG / YJ_FLAGS / YJ_SHOTS
// 要求：Node.js ≥ 22（全局 WebSocket / fetch）

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------------- 极简 YAML 子集解析（键值/嵌套/列表/注释，够用） ----------------
function parseYaml(text) {
  const lines = text.split(/\r?\n/).map((raw, i) => ({ raw, no: i + 1 }))
    .filter(l => { const t = l.raw.trim(); return t && !t.startsWith('#'); });
  function val(s) {
    if (s === '') return '';
    if (/^"(.*)"$/.test(s)) return s.slice(1, -1);
    if (/^'(.*)'$/.test(s)) return s.slice(1, -1);
    if (s === 'true' || s === 'false') return s === 'true';
    if (/^-?\d+$/.test(s)) return Number(s);
    if (/^-?\d+\.\d+$/.test(s)) return Number(s);
    return s;
  }
  const stripComment = s => String(s).replace(/^\s*#.*$/, '').replace(/\s+#.*$/, '').trim();
  const root = {};
  const stack = [{ indent: -1, value: root }];
  for (let i = 0; i < lines.length; i++) {
    const { raw, no } = lines[i];
    const indent = raw.match(/^ */)[0].length;
    const content = raw.trim();
    if (content.startsWith('- ')) {
      while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
      const parent = stack[stack.length - 1].value;
      if (!Array.isArray(parent)) throw new Error(`line ${no}: '-' under a non-list`);
      const rest = stripComment(content.slice(2).trim());
      const mm = rest.match(/^([^:]+):(?:\s*(.*))?$/);
      if (mm) {
        const item = {};
        parent.push(item);
        stack.push({ indent, value: item });
        const v = mm[2] === undefined || mm[2] === '' ? '' : val(stripComment(mm[2]));
        item[mm[1].trim()] = v;
      } else {
        parent.push(val(rest));
      }
      continue;
    }
    const m = content.match(/^([^:]+):(?:\s*(.*))?$/);
    if (!m) throw new Error(`line ${no}: 无法解析 "${content}"`);
    while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
    const parent = stack[stack.length - 1].value;
    const key = m[1].trim();
    const rawVal = m[2] === undefined ? undefined : stripComment(m[2]);
    const next = lines[i + 1];
    const nextIndent = next ? next.raw.match(/^ */)[0].length : -1;
    const nextIsList = next && nextIndent > indent && next.raw.trim().startsWith('- ');
    if (rawVal === undefined || rawVal === '') {
      parent[key] = nextIsList ? [] : {};
      if (nextIndent > indent) stack.push({ indent, value: parent[key] });
    } else {
      parent[key] = val(rawVal);
    }
  }
  return root;
}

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
const settings = { params: cfgExam.exam?.sampleSize ? { sampleSize: cfgExam.exam.sampleSize, batchSize: cfgExam.exam.batchSize } : {}, ...cfgSettings };
const params = { sampleSize: 20, batchSize: 50, relayWaitMinutes: 1, submitTimeoutMs: 30000, ...(settings.params || {}) };
const paths = { workDir: './data', rubric: 'config/rubric.md', ...(settings.paths || {}) };
const workDir = path.resolve(ROOT, paths.workDir);
const SHOTS = path.resolve(ROOT, process.env.YJ_SHOTS || path.join(workDir, 'shots'));
const SCORES = path.resolve(ROOT, process.env.YJ_SCORES || path.join(workDir, 'scores'));
fs.mkdirSync(SHOTS, { recursive: true });
fs.mkdirSync(SCORES, { recursive: true });

function lineOfPort(port) {
  const a = accounts.find(x => String(x.port) === String(port));
  return a ? a.id : (process.env.YJ_LINE || 'X');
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
  const hash = (url || '').split('#')[1] || '';
  const qs = new URLSearchParams(hash.split('?')[1] || '');
  const m = raw.match(/试题ID[:：]\s*(\d+)/);
  const pm = raw.match(/(\d+)\/(\d+)\/(\d+)/);
  return {
    url, host: (url || '').replace(/^https?:\/\//, '').split('/')[0],
    isNew: /yj5/.test(url || ''),
    examId: m ? m[1] : '',
    prog: pm ? pm[0] : '',
    tz: qs.get('tz') || '',
    examGuid: qs.get('examGuid') || '',
    teacherGuid: qs.get('teacherGuid') || '',
    marking: !!m,
  };
}

// ---------------- 各子命令 ----------------
const action = process.argv[2];
const args = process.argv.slice(3);
const flagApi = args.includes('--api');

function pickLine(port) {
  return process.env.YJ_LINE || lineOfPort(port);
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
  const lineId = pickLine(port);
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

async function doGrab(tag) {
  const port = process.env.YJ_PORT || (accounts[0] && accounts[0].port) || '9225';
  const c = await cdp(port);
  const before = await pageState(c);
  if (!before.examId) { console.error('NOT_MARKING', JSON.stringify(before)); c.ws.close(); process.exit(1); }
  const lineId = pickLine(port);
  const group = resolveGroup(before, lineId);
  const meta = { tag, ts: new Date().toISOString(), line: lineId, group, examId: before.examId, prog: before.prog, source: '', url: '', bytes: 0 };

  // 路径一（新版）：ReviewData 接口取当前卷原图，itemId 必须 == 页面试题ID
  if (before.isNew && before.examGuid) {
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
      if (found && (found.image?.url2 || found.image?.url)) {
        const imgUrl = found.image.url2 || found.image.url;
        const r = await fetch(imgUrl, { headers: { 'User-Agent': 'Mozilla/5.0' } });
        if (!r.ok) throw new Error('图片 HTTP ' + r.status);
        const buf = Buffer.from(await r.arrayBuffer());
        if (buf.length < 500) throw new Error('图片太小，疑似占位图');
        const out = path.join(SHOTS, `${tag}.jpg`);
        fs.writeFileSync(out, buf);
        meta.source = 'reviewdata'; meta.url = imgUrl; meta.bytes = buf.length; meta.itemId = found.id;
        meta.sha256 = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
        fs.writeFileSync(path.join(SHOTS, `${tag}.json`), JSON.stringify(meta, null, 2));
        console.log('OK', JSON.stringify(meta));
        c.ws.close(); return;
      }
    } catch (e) { console.log('REVIEWDATA_FAIL', e.message); }
  }

  // 质量守则第 1 条：新版界面绝不回退到「页面最后一张 yjimage」（会抓到下一份卷）。
  // performance 抓图只允许旧版界面使用。
  if (before.isNew) {
    console.log('NEWUI_NO_FULL_IMAGE 新版界面取不到 ReviewData 原图：不抓页面缓存图，仅截图兜底，判分前请人工确认卷面。');
  } else {
    // 路径二（旧版）：performance 里最后一张 yjimage 原图
    try {
      const urls = await c.ev(`JSON.stringify(performance.getEntriesByType('resource').map(e=>e.name).filter(u=>/yjimage|oss/i.test(u)).slice(-5))`);
      const arr = JSON.parse(urls || '[]');
      if (arr.length) {
        const r = await fetch(arr[arr.length - 1], { headers: { 'User-Agent': 'Mozilla/5.0' } });
        const buf = Buffer.from(await r.arrayBuffer());
        if (r.ok && buf.length > 500) {
          const out = path.join(SHOTS, `${tag}.jpg`);
          fs.writeFileSync(out, buf);
          meta.source = 'performance'; meta.url = arr[arr.length - 1]; meta.bytes = buf.length;
          meta.sha256 = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
          fs.writeFileSync(path.join(SHOTS, `${tag}.json`), JSON.stringify(meta, null, 2));
          console.log('OK', JSON.stringify(meta));
          c.ws.close(); return;
        }
      }
    } catch (e) { console.log('PERF_FAIL', e.message); }
  }

  // 路径三：整页截图兜底（取证用，判分需谨慎）
  const shot = await c.send('Page.captureScreenshot', { format: 'png' });
  const buf = Buffer.from(shot.data, 'base64');
  const out = path.join(SHOTS, `${tag}.png`);
  fs.writeFileSync(out, buf);
  meta.source = 'screenshot'; meta.bytes = buf.length;
  meta.sha256 = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
  fs.writeFileSync(path.join(SHOTS, `${tag}.json`), JSON.stringify(meta, null, 2));
  console.log('OK', JSON.stringify(meta), '（仅截图兜底：判分前请确认卷面完整）');
  c.ws.close();
}

async function doSubmit(tag, score, note) {
  const port = process.env.YJ_PORT || (accounts[0] && accounts[0].port) || '9225';
  const lineId = pickLine(port);
  const c = await cdp(port);
  const before = await pageState(c);
  if (!before.examId) { console.error('NOT_MARKING', JSON.stringify(before)); c.ws.close(); process.exit(1); }
  const group = resolveGroup(before, lineId);
  const gc = groupConf(group);
  if (!(score >= 0 && score <= gc.fullScore && score % gc.scoreStep === 0)) {
    console.error(`SCORE_RANGE ${score} 不在 [0,${gc.fullScore}] 或不是步长 ${gc.scoreStep} 的整数倍（题组 ${group}）`);
    c.ws.close(); process.exit(2);
  }
  const logFile = process.env.YJ_LOG || path.join(SCORES, `scores-${lineId}-${group}.csv`);
  const flagFile = process.env.YJ_FLAGS || path.join(SCORES, `flags-${lineId}-${group}.jsonl`);
  const stamp = new Date().toISOString();
  const waitAdvance = async () => {
    await sleep(1500);
    let after = await pageState(c);
    // 平台计数会延迟：先不动页面观察 12 秒，没变化再 reload 观察一轮
    if (after.prog === before.prog && after.examId === before.examId) {
      for (let i = 0; i < 8; i++) { await sleep(1500); after = await pageState(c); if (after.prog !== before.prog && after.examId !== before.examId) return after; }
      await c.send('Page.reload', { ignoreCache: false });
      await sleep(12000);
      for (let i = 0; i < 12; i++) { after = await pageState(c); if (after.examId && after.prog !== before.prog) break; await sleep(1500); }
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
    if (setres === 'no #tbs1') { console.error('OLD_UI_INPUT_NOT_FOUND'); c.ws.close(); process.exit(3); }
    await sleep(800);
    await c.ev(`(()=>{const b=document.querySelector('#subfen'); if(!b) return 'no btn'; b.click(); return 'clicked';})()`);
    after = await waitAdvance();
  }

  // 质量守则：进度 +1 **且** 换卷才算成功（与红线、历史脚本 yj14api 一致）
  const ok = after.examId !== before.examId && after.prog !== before.prog;
  console.log('AFTER', JSON.stringify({ before: { examId: before.examId, prog: before.prog }, after: { examId: after.examId, prog: after.prog } }));
  if (!ok) {
    console.error('VERIFY_FAILED 进度没涨或没换卷：先 reload 人工核对是否已入账，确认没进才重试一次。本次未写记录。');
    c.ws.close(); process.exit(5);
  }
  const noteSafe = (note || '').replace(/"/g, '""');
  fs.appendFileSync(logFile, `${stamp},${tag},${score},${before.prog}->${after.prog},"${noteSafe}"\n`);
  fs.appendFileSync(flagFile, JSON.stringify({ tag, score, note: note || '', examId: before.examId, nextExamId: after.examId, ts: stamp }) + '\n');
  console.log('SUCCESS', JSON.stringify({ tag, score, examId: before.examId, nextExamId: after.examId, prog: before.prog + '->' + after.prog, log: path.basename(logFile) }));
  c.ws.close();
}

async function doVerify(tag) {
  const port = process.env.YJ_PORT || (accounts[0] && accounts[0].port) || '9225';
  const lineId = pickLine(port);
  const c = await cdp(port);
  const s = await pageState(c);
  const group = resolveGroup(s, lineId);
  const flagFile = process.env.YJ_FLAGS || path.join(SCORES, `flags-${lineId}-${group}.jsonl`);
  let last = null;
  if (fs.existsSync(flagFile)) {
    const rows = fs.readFileSync(flagFile, 'utf8').split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l));
    last = tag ? rows.filter(r => r.tag === tag).pop() : rows.pop();
  }
  console.log(JSON.stringify({ platform: { examId: s.examId, prog: s.prog, tz: s.tz }, lastRecord: last || null }, null, 2));
  c.ws.close();
}

switch (action) {
  case 'state': await doState(); break;
  case 'lines': await doLines(); break;
  case 'grab': if (!args[0]) { console.error('usage: grab <tag>'); process.exit(1); } await doGrab(args[0]); break;
  case 'submit': {
    const tag = args[0]; const score = Number(args[1]); const note = args.slice(2).filter(a => !a.startsWith('--')).join(' ');
    if (!tag || !Number.isFinite(score)) { console.error('usage: submit <tag> <分数> "备注" [--api]'); process.exit(1); }
    await doSubmit(tag, score, note);
    break;
  }
  case 'verify': await doVerify(args[0]); break;
  default:
    console.log(`yj.mjs — 七天网络阅卷工具
  state                读当前阅卷页状态（线/题组/examId/进度）
  lines                列出各线账号（不含密码）
  grab <tag>           抓当前卷图（examId 校验）→ data/shots/
  submit <tag> <分> "备注" [--api]   判分提交，成功自动写 CSV+JSONL
  verify [<tag>]       核对最后一条记录与平台当前状态`);
}

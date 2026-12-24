// check.mjs — 开工前体检：配置齐全性 / 账号填写 / 题组配置 / Node 版本
// 退出码：0 = 可以开工（可能带警告）；1 = 有硬错误必须处理
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
let errors = 0, warns = 0;
const err = m => { console.error('[错误] ' + m); errors++; };
const warn = m => { console.log('[警告] ' + m); warns++; };
const info = m => console.log('[提示] ' + m);
const ok = m => console.log('[通过] ' + m);

// Node 版本
const major = Number(process.version.match(/^v(\d+)/)?.[1] || 0);
if (major >= 22) ok(`Node ${process.version}`);
else err(`Node ${process.version} 太旧，需要 ≥ 22（全局 WebSocket/fetch）`);

// 配置解析（复用 yj.mjs 的极简 YAML）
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
        item[mm[1].trim()] = mm[2] === undefined || mm[2] === '' ? '' : val(stripComment(mm[2]));
      } else parent.push(val(rest));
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
    } else parent[key] = val(rawVal);
  }
  return root;
}

function load(name) {
  const p = path.join(ROOT, 'config', name);
  const pEx = p.replace('.yaml', '.example.yaml');
  if (fs.existsSync(p)) {
    try { return { cfg: parseYaml(fs.readFileSync(p, 'utf8')), used: p }; }
    catch (e) { err(`${name} 解析失败：${e.message}`); return { cfg: null, used: p }; }
  }
  if (fs.existsSync(pEx)) {
    try { warn(`未找到 ${name}，正在用 ${name.replace('.yaml', '.example.yaml')}（正式开工前请复制并填写）`); return { cfg: parseYaml(fs.readFileSync(pEx, 'utf8')), used: pEx }; }
    catch (e) { err(`${name}.example 解析失败：${e.message}`); return { cfg: null, used: pEx }; }
  }
  err(`缺 ${name}（也没有 .example）`);
  return { cfg: null, used: p };
}

// 账号
const a = load('accounts.yaml');
const realAccounts = a.used && !a.used.includes('.example.yaml');   // 真实配置 → 占位符算硬错误
const strict = (m, isReal) => (isReal ? err(m) : warn(m));
if (a.cfg) {
  const list = a.cfg.accounts || [];
  if (!list.length) strict('accounts 列表为空', realAccounts);
  const ports = new Set();
  for (const x of list) {
    if (!x.id) { err('有账号缺 id'); continue; }
    if (!x.port) { err(`线 ${x.id} 缺 port`); continue; }
    if (ports.has(String(x.port))) err(`端口 ${x.port} 重复`);
    ports.add(String(x.port));
    for (const k of ['username', 'orgCode']) {
      const v = String(x[k] || '');
      if (!v || /账号|组织代码/.test(v)) strict(`线 ${x.id} 的 ${k} 还是占位符（正式开工前必须填）`, realAccounts);
    }
    // 密码仅用于人工登录，本库代码不读取；占位只提示不报警告
    const pv = String(x.password || '');
    if (!pv || /密码/.test(pv)) info(`线 ${x.id} 的 password 未填（仅人工登录时需要，代码不会读取）`);
    ok(`线 ${x.id}：端口 ${x.port}，账号 ${String(x.username || '').slice(0, 12)}…`);
  }
}

// 考试/题组
const e = load('exam.yaml');
const realExam = e.used && !e.used.includes('.example.yaml');
if (e.cfg) {
  const exam = e.cfg.exam || {};
  const groups = exam.groups || [];
  if (!exam.name) strict('exam.name 未填', realExam);
  if (!groups.length) strict('groups 为空', realExam);
  for (const g of groups) {
    if (!g.id) { err('有题组缺 id'); continue; }
    if (!(g.fullScore > 0)) err(`题组 ${g.id} 缺满分 fullScore`);
    if (!(g.scoreStep >= 1)) strict(`题组 ${g.id} 未配 scoreStep（按 1 处理）`, realExam);
    ok(`题组 ${g.id}：满分 ${g.fullScore}，步长 ${g.scoreStep || 1}`);
  }
  const order = exam.groupOrder || [];
  if (order.length) {
    const ids = groups.map(g => g.id);
    for (const o of order) if (!ids.includes(o)) strict(`groupOrder 里的 ${o} 不在 groups 里`, realExam);
  }
}

// 阅卷标准
const rubric = path.join(ROOT, 'config', 'rubric.md');
if (!fs.existsSync(rubric)) err('缺 config/rubric.md');
else {
  const t = fs.readFileSync(rubric, 'utf8');
  // 有真实账号配置却还没定稿标准 → 硬错误；纯新克隆（只有 example）→ 警告
  if (/尚未定稿/.test(t)) strict('config/rubric.md 还是占位文件：批量阅卷前必须走完第 1–4 步定稿', realAccounts || realExam);
  else ok('config/rubric.md 已就绪');
}

// 工具链
for (const f of ['tools/yj.mjs', 'tools/lib.mjs', 'tools/summary.mjs', 'tools/relay.mjs', 'tools/launch-edge.mjs']) {
  if (!fs.existsSync(path.join(ROOT, f))) err(`缺 ${f}`);
}

// Edge 路径（settings.yaml 或 example）
const s = load('settings.yaml');
if (s.cfg) {
  const edge = s.cfg.browser && s.cfg.browser.edgePath;
  if (edge) {
    if (fs.existsSync(edge)) ok(`Edge: ${edge}`);
    else warn(`Edge 路径不存在：${edge}（按 settings.yaml 的 browser.edgePath 修改）`);
  } else {
    info('settings 未配置 browser.edgePath（launch-edge 会用默认路径或 PATH 里的 msedge）');
  }
}

console.log(`\n结果：${errors} 个错误，${warns} 个警告。`);
console.log(errors ? '有硬错误，处理完再开工。' : (warns ? '可以开工（先处理警告项）。' : '全部就绪，可以开工。'));
process.exit(errors ? 1 : 0);

// summary.mjs — 汇总 data/scores/*.csv：份数/均分/得分率/分布/0分卷/满分卷；--disputes 出问题卷清单
// CSV 行格式：ISO时间,tag,分数,进度前->后,"备注"
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const disputes = process.argv.includes('--disputes');

// ---- 极简 YAML 子集解析（与 check.mjs 同款）----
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

function readCfg(name) {
  const p = path.join(ROOT, 'config', name);
  const pEx = p.replace('.yaml', '.example.yaml');
  const f = fs.existsSync(p) ? p : pEx;
  if (!fs.existsSync(f)) return null;
  try { return parseYaml(fs.readFileSync(f, 'utf8')); } catch { return null; }
}

// ---- 读取配置（settings 的 workDir / exam 的题组满分，均带回退）----
const cfgSettings = readCfg('settings.yaml') || {};
const workDir = process.env.YJ_WORKDIR || (cfgSettings.paths && cfgSettings.paths.workDir) || 'data';
const SCORES = path.resolve(ROOT, process.env.YJ_SCORES || path.join(workDir, 'scores'));
const cfgExam = readCfg('exam.yaml') || {};
const exam = cfgExam.exam || {};
const groups = (exam.groups || []).map(g => ({ id: g.id, fullScore: Number(g.fullScore) || 0 }));
const groupOrder = exam.groupOrder || groups.map(g => g.id);

function groupOf(file, tag) {
  const m = String(file).match(/scores-(?:[^-]+)-(.+)\.csv$/i);
  if (m) return m[1];
  const g = groups.find(x => new RegExp(x.id.replace('.', '\\.')).test(tag)) || groups.find(x => new RegExp(x.id.replace('.', '\\.')).test(file));
  return g ? g.id : '未分组';
}

function parseCsvLine(line) {
  const m = line.match(/^([^,]*),([^,]*),([^,]*),([^,]*),(.*)$/);
  if (!m) return null;
  let note = m[5].trim();
  if (note.startsWith('"') && note.endsWith('"')) note = note.slice(1, -1).replace(/""/g, '"');
  return { time: m[1], tag: m[2], score: Number(m[3]), prog: m[4], note };
}

const rows = [];
if (fs.existsSync(SCORES)) {
  for (const f of fs.readdirSync(SCORES)) {
    if (!/\.csv$/i.test(f)) continue;
    const lines = fs.readFileSync(path.join(SCORES, f), 'utf8').split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      const r = parseCsvLine(line);
      if (!r || !Number.isFinite(r.score)) continue;
      rows.push({ ...r, file: f, group: groupOf(f, r.tag) });
    }
  }
}

// 去重：同 tag 保留最后一条（复核改分后的为准）
const byTag = new Map();
for (const r of rows) byTag.set(r.tag, r);
const list = [...byTag.values()];
if (!list.length) { console.log('scores 目录没有记录'); process.exit(0); }

const order = [...groupOrder, '未分组'];
const stat = {};
for (const r of list) (stat[r.group] ||= []).push(r);

for (const g of [...new Set([...Object.keys(stat), ...order])]) {
  const arr = stat[g];
  if (!arr) continue;
  const sc = arr.map(x => x.score);
  const sum = sc.reduce((a, b) => a + b, 0);
  const avg = (sum / sc.length).toFixed(2);
  const conf = groups.find(x => x.id === g);
  // 配置里有满分用配置；没有才用组内最高分兜底（并标注「兜底」）
  const full = conf && conf.fullScore > 0 ? conf.fullScore : Math.max(...sc);
  const fullNote = conf && conf.fullScore > 0 ? '' : '（满分兜底）';
  const dist = {};
  for (const s of sc) dist[s] = (dist[s] || 0) + 1;
  const keys = Object.keys(dist).map(Number).sort((a, b) => b - a);
  console.log(`\n== ${g} ==`);
  console.log(`份数 ${sc.length}，均分 ${avg}，得分率 ${full ? ((sum / sc.length / full) * 100).toFixed(1) + '%' : '?'}，0分卷 ${dist[0] || 0}，满分卷 ${dist[full] || 0}${fullNote}`);
  console.log('分布：' + keys.map(k => `${k}分×${dist[k]}`).join('  '));
  if (!disputes) console.log('明细：' + arr.slice(0, 400).map(x => `${x.tag}=${x.score}`).join(' '));
}

if (disputes) {
  console.log('\n==== 问题卷清单（人工复核） ====');
  const bad = list.filter(r => /看不清|待核|缺图|差\d|复核|边界|误提交|重评/.test(r.note || '') || r.score === 0);
  for (const r of bad) console.log(`${r.tag}\t${r.group}\t${r.score}分\t${r.note || '(0分，需二次确认)'}`);
  if (!bad.length) console.log('（无）');
}

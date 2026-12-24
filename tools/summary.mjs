// summary.mjs — 汇总 data/scores/*.csv：份数/均分/得分率/分布/0分卷/满分卷；--disputes 出问题卷清单
// CSV 行格式：ISO时间,tag,分数,进度前->后,"备注"
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const SCORES = path.resolve(ROOT, process.env.YJ_SCORES || 'data/scores');
const disputes = process.argv.includes('--disputes');

// ---- 读取题组配置（满分/顺序）----
let groups = [];
try {
  const t = fs.readFileSync(path.join(ROOT, 'config', 'exam.yaml'), 'utf8');
  const ids = [...t.matchAll(/^\s*-\s*id:\s*"?([^"\n]+)"?/gm)].map(m => m[1].trim());
  const scores = [...t.matchAll(/fullScore:\s*(\d+)/gm)].map(m => Number(m[1]));
  groups = ids.map((id, i) => ({ id, fullScore: scores[i] || 0 }));
} catch { /* 无 exam.yaml 时按文件名兜底 */ }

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

const order = [...(groups.map(g => g.id)), '未分组'];
const stat = {};
for (const r of list) (stat[r.group] ||= []).push(r);

for (const g of [...new Set([...Object.keys(stat), ...order])]) {
  const arr = stat[g];
  if (!arr) continue;
  const sc = arr.map(x => x.score);
  const sum = sc.reduce((a, b) => a + b, 0);
  const avg = (sum / sc.length).toFixed(2);
  const full = groups.find(x => x.id === g)?.fullScore || Math.max(...sc);
  const dist = {};
  for (const s of sc) dist[s] = (dist[s] || 0) + 1;
  const keys = Object.keys(dist).map(Number).sort((a, b) => b - a);
  console.log(`\n== ${g} ==`);
  console.log(`份数 ${sc.length}，均分 ${avg}，得分率 ${full ? ((sum / sc.length / full) * 100).toFixed(1) + '%' : '?'}，0分卷 ${dist[0] || 0}，满分卷 ${dist[full] || 0}`);
  console.log('分布：' + keys.map(k => `${k}分×${dist[k]}`).join('  '));
  if (!disputes) console.log('明细：' + arr.slice(0, 400).map(x => `${x.tag}=${x.score}`).join(' '));
}

if (disputes) {
  console.log('\n==== 问题卷清单（人工复核） ====');
  const bad = list.filter(r => /看不清|待核|缺图|差\d|复核|边界|误提交|重评/.test(r.note || '') || r.score === 0);
  for (const r of bad) console.log(`${r.tag}\t${r.group}\t${r.score}分\t${r.note || '(0分，需二次确认)'}`);
  if (!bad.length) console.log('（无）');
}

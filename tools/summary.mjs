// summary.mjs — 汇总 scores/*.csv：份数/均分/得分率/分布/0分卷/满分卷；--disputes 出问题卷清单
// CSV 行格式：ISO时间,tag,分数,进度前->后,"备注"
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseYaml, parseCsvLine, summarize } from './lib.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const disputes = process.argv.includes('--disputes');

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
  const esc = id => String(id).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const g = groups.find(x => new RegExp(esc(x.id)).test(tag)) || groups.find(x => new RegExp(esc(x.id)).test(file));
  return g ? g.id : '未分组';
}

const rows = [];
if (fs.existsSync(SCORES)) {
  for (const f of fs.readdirSync(SCORES)) {
    if (!/\.csv$/i.test(f)) continue;
    const lines = fs.readFileSync(path.join(SCORES, f), 'utf8').split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      const r = parseCsvLine(line);
      if (!r) continue;
      rows.push({ ...r, file: f, group: groupOf(f, r.tag) });
    }
  }
}

if (!rows.length) { console.log('scores 目录没有记录'); process.exit(0); }

const { rows: dedupRows, perGroup, disputes: disputeRows } = summarize(rows, groups);
const order = [...groupOrder, '未分组'];
for (const g of [...new Set([...perGroup.map(x => x.group), ...order])]) {
  const s = perGroup.find(x => x.group === g);
  if (!s) continue;
  const keys = Object.keys(s.dist).map(Number).sort((a, b) => b - a);
  const fullNote = s.fullFromConfig ? '' : '（满分兜底）';
  console.log(`\n== ${s.group} ==`);
  console.log(`份数 ${s.count}，均分 ${s.avg.toFixed(2)}，得分率 ${s.full ? ((s.avg / s.full) * 100).toFixed(1) + '%' : '?'}，0分卷 ${s.zero}，满分卷 ${s.fullCount}${fullNote}`);
  console.log('分布：' + keys.map(k => `${k}分×${s.dist[k]}`).join('  '));
  if (!disputes) {
    const list = dedupRows.filter(r => r.group === g);
    console.log('明细：' + list.slice(0, 400).map(x => `${x.tag}=${x.score}`).join(' '));
  }
}

if (disputes) {
  console.log('\n==== 问题卷清单（人工复核） ====');
  for (const r of disputeRows) console.log(`${r.tag}\t${r.group}\t${r.score}分\t${r.note || '(0分，需二次确认)'}`);
  if (!disputeRows.length) console.log('（无）');
}

// lib.mjs — 阅卷工具公共库（纯函数，无外部依赖，供 tools/*.mjs 与 test.mjs 复用）

// ---- 极简 YAML 子集解析（键值/嵌套/列表/注释）----
export function parseYaml(text) {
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

// ---- 从阅卷页 body.innerText 提取状态（不依赖页面结构，只认文本）----
export function parsePageText(raw) {
  const text = typeof raw === 'string' ? raw : '';
  const examId = (text.match(/试题ID[:：]\s*(\d+)/) || [])[1] || '';
  const prog = (text.match(/(\d+)\/(\d+)\/(\d+)/) || [])[0] || '';
  const finished = /当前任务已完成|已完成当前题组|当前题组已完成|已完成当前考试科目全部题组评阅任务|恭喜/.test(text);
  const firstLine = text.split('\n').map(x => x.trim()).find(Boolean) || '';
  return { examId, prog, finished, title: firstLine, marking: !!examId, raw: text };
}

// ---- 解析进度 "本账号已阅/配额/剩余总量" ----
export function parseProg(prog) {
  const m = String(prog || '').match(/(\d+)\/(\d+)\/(\d+)/);
  if (!m) return { self: NaN, quota: NaN, remain: NaN, raw: prog || '' };
  return { self: Number(m[1]), quota: Number(m[2]), remain: Number(m[3]), raw: prog };
}

// ---- 提交后推进判定（纯函数，可测试）----
// 返回：'ok' 已阅数+1且换卷 / 'need-server-check' 组末·换组·进度重置等不明确态，需服务端回查 / 'fail' 未推进
export function judgeAdvance(beforeProg, afterProg, beforeExamId, afterExamId, finished) {
  const b = parseProg(beforeProg);
  const a = parseProg(afterProg);
  const selfAdvanced = Number.isFinite(b.self) && Number.isFinite(a.self) && a.self === b.self + 1;
  const examChanged = String(afterExamId || '') !== String(beforeExamId || '');
  const reset = Number.isFinite(b.self) && Number.isFinite(a.self) && a.self < b.self;   // 换题组后进度重置
  if (selfAdvanced && examChanged) return 'ok';
  if (finished || !String(afterExamId || '') || reset) return 'need-server-check';
  if (examChanged && !selfAdvanced) return 'fail';      // 换了卷但本账号已阅数没+1：不是本次提交入的账
  return 'fail';
}

// ---- 解析 scores CSV 行：ISO时间,tag,分数,进度前->后,"备注" ----
export function parseCsvLine(line) {
  const m = String(line).match(/^([^,]*),([^,]*),([^,]*),([^,]*),(.*)$/);
  if (!m) return null;
  let note = m[5].trim();
  if (note.startsWith('"') && note.endsWith('"')) note = note.slice(1, -1).replace(/""/g, '"');
  const score = Number(m[3]);
  if (!Number.isFinite(score)) return null;
  return { time: m[1], tag: m[2], score, prog: m[4], note };
}

// ---- 汇总统计（rows: [{tag,score,note,group}], groups: [{id,fullScore}]）----
export function summarize(rows, groups = []) {
  const byTag = new Map();
  for (const r of rows) byTag.set(r.tag, r);           // 同 tag 去重，保留最后一条
  const list = [...byTag.values()];
  const perGroup = [];
  const stat = new Map();
  for (const r of list) {
    if (!stat.has(r.group)) stat.set(r.group, []);
    stat.get(r.group).push(r);
  }
  const groupIds = groups.map(g => g.id);
  for (const g of [...new Set([...stat.keys(), ...groupIds])]) {
    const arr = stat.get(g);
    if (!arr) continue;
    const sc = arr.map(x => x.score);
    const sum = sc.reduce((a, b) => a + b, 0);
    const conf = groups.find(x => x.id === g);
    const full = conf && conf.fullScore > 0 ? conf.fullScore : Math.max(...sc);
    const dist = {};
    for (const s of sc) dist[s] = (dist[s] || 0) + 1;
    perGroup.push({
      group: g, count: sc.length, avg: sum / sc.length, sum,
      full, fullFromConfig: !!(conf && conf.fullScore > 0),
      dist, zero: dist[0] || 0, fullCount: dist[full] || 0,
    });
  }
  const disputes = list.filter(r => /看不清|待核|缺图|差\d|复核|边界|误提交|重评/.test(r.note || '') || r.score === 0);
  return { rows: list, perGroup, disputes };
}

// ---- 本机日期（YYYY-MM-DD，按本机时区）----
export function localDate() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

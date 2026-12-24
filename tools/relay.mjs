// relay.mjs — 生成下一棒提示词（接力排班）
// 用法：node tools\relay.mjs <线> <题组> <下一份序号>
//       例：node tools\relay.mjs A 一.13 51
// 输出：归档文件名建议 + 填好变量的 P6 提示词 + 自动任务排班参数
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { localDate } from './lib.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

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

const line = process.argv[2];
const group = process.argv[3];
const startNum = Number(process.argv[4]);
if (!line || !group || !Number.isFinite(startNum)) {
  console.error('usage: relay <线> <题组> <下一份序号>');
  process.exit(1);
}

const readCfg = name => {
  const p = path.join(ROOT, 'config', name);
  const pEx = p.replace('.yaml', '.example.yaml');
  return parseYaml(fs.readFileSync(fs.existsSync(p) ? p : pEx, 'utf8'));
};

const cfg = readCfg('exam.yaml');
const exam = cfg.exam || {};
const groups = exam.groups || [];
const groupOrder = exam.groupOrder || groups.map(g => g.id);
const gc = groups.find(g => g.id === group) || { id: group, fullScore: 0, scoreStep: 1 };
// 批量大小：settings.yaml 优先，其次 exam.yaml，最后默认 50
const settingsCfg = readCfg('settings.yaml');
const batchSize = (settingsCfg.params && settingsCfg.params.batchSize) || exam.batchSize || 50;
const acctCfg = readCfg('accounts.yaml');
const acct = (acctCfg.accounts || []).find(a => a.id === line) || { port: '?' };
// 提示词里不再出现端口：线跟人走（teacherGuid / 页面账号识别），请先跑 state 核对。
const endNum = startNum + batchSize - 1;
const pad = n => String(n).padStart(3, '0');
const gi = groupOrder.indexOf(group);
const nextGroup = gi >= 0 && gi < groupOrder.length - 1 ? groupOrder[gi + 1] : '(无，全部题组完成)';
// 用本机时区生成日期（保证凌晨 0–8 点归档名不落前一天）
const today = localDate();

const prompt = `你是「${exam.name}」批量阅卷的 ${line} 线下一棒。只批 ${group}，只碰 ${line} 线窗口（线按 URL 里的 teacherGuid / 页面账号识别，先跑 state 核对；不要按端口认线）。

开工先做：
1. 读 config/rubric.md（定稿标准）+ workflow/05-质量守则与红线.md。
2. node tools\\yj.mjs state 确认窗口在阅卷页、当前题组 ${group}。标签全流程连续编号：本棒从 ${line}-${pad(startNum)} 起（上一棒末序号是 ${pad(startNum - 1)}）。
3. 错线/错题组/掉线 → 停下报告，不要硬来。

本棒任务：
- 标签 ${line}-${pad(startNum)} ～ ${line}-${pad(endNum)}，共 ${batchSize} 份（该题组剩余不足则批到剩余 0 即收尾）。
- 每份动作：state → grab <tag> → 读图判分（看不清用 python tools\\crop.py 放大）→ submit <tag> <分> "简注"（新版界面加 --api）→ 核对进度 +1 且换卷。
- 0 分/差≥3/组末卷 → 原图二次确认。
- 判分只依据 config/rubric.md；分数 ∈ [0, ${gc.fullScore}] 且是 ${gc.scoreStep} 的整数倍。

收尾（满 ${batchSize} 份 / 该组剩余到 0）：
1. 写归档 data/archive/${today}-${group}-${line}-${pad(startNum)}-${pad(endNum)}.md（模板 templates/batch-handover.example.md），必须含「缺图/待核清单」。
2. 若该组剩余为 0 → 换下一题组 ${nextGroup}；四组全完 → 退役，不再排棒。若本组还有剩余 → node tools\\relay.mjs ${line} ${group} ${endNum + 1} 生成下一棒。
3. 排下一棒一次性自动任务（DTSTART;TZID=Asia/Shanghai:<收尾+1分钟> + RRULE:FREQ=DAILY;COUNT=1，target=new_once）；无自动任务能力则写明「下一棒提示词已生成，等新会话接」。
4. 本会话到此为止，不碰别的线。

红线：一个账号一处登录；不串号；不碰密码；不重复提交；不改口径。`;

console.log('===== 归档文件名 =====');
console.log(`data/archive/${today}-${group}-${line}-${pad(startNum)}-${pad(endNum)}.md`);
console.log('\n===== 下一棒提示词（复制使用） =====');
console.log(prompt);
console.log('\n===== 自动任务排班（DeepSeek Harness schedule_create） =====');
console.log(`title: 续批 ${line} ${group} ${pad(startNum)}-${pad(endNum)}`);
console.log('rrule: DTSTART;TZID=Asia/Shanghai:<收尾时间+1分钟>\\nRRULE:FREQ=DAILY;COUNT=1');
console.log('target: new_once');

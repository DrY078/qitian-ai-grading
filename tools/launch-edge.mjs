// launch-edge.mjs — 按 config/accounts.yaml 一键启动各线的 Edge 窗口（CDP 调试端口）
// 每个账号一个独立 user-data-dir + 端口；启动后请人工登录 office.7net.cc。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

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

const cfgPath = path.join(ROOT, 'config', 'accounts.yaml');
if (!fs.existsSync(cfgPath)) {
  console.error('没有 config/accounts.yaml。请先复制 accounts.example.yaml 并填写账号。');
  process.exit(1);
}
const cfg = parseYaml(fs.readFileSync(cfgPath, 'utf8'));
const accounts = (cfg.accounts || []).filter(a => a.id && a.port);

// settings 里读 Edge 路径
let edgePath = 'msedge.exe';
const sp = path.join(ROOT, 'config', 'settings.yaml');
if (fs.existsSync(sp)) {
  const s = parseYaml(fs.readFileSync(sp, 'utf8'));
  if (s?.browser?.edgePath) edgePath = s.browser.edgePath;
}
const candidates = [edgePath,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe'];
const edge = candidates.find(p => { try { return fs.existsSync(p); } catch { return false; } }) || candidates[0];
if (!fs.existsSync(edge)) console.log('提示：没找到 Edge，将尝试 PATH 里的 msedge.exe');

for (const a of accounts) {
  const profileDir = path.join(ROOT, 'data', 'profiles', `profile-${a.id}`);
  fs.mkdirSync(profileDir, { recursive: true });
  const args = [
    `--remote-debugging-port=${a.port}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run', '--no-default-browser-check',
    '--start-maximized',
  ];
  spawn(edge, args, { detached: true, stdio: 'ignore', windowsHide: false }).unref();
  console.log(`线 ${a.id}：端口 ${a.port}，窗口已启动 → 请人工打开 https://office.7net.cc/ 登录（账号 ${a.username || '?'}）`);
  await new Promise(r => setTimeout(r, 1500));
}
console.log('\n全部窗口已启动。登录完成后用 `node tools\\yj.mjs state` 验证（可配 YJ_PORT 指定线）。');

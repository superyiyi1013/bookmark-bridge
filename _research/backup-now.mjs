// 跑真实书签 e2e 之前的强制备份（AGENTS 规矩 9）。
// 用法：BUN_EXE=<bun 绝对路径> node _research/backup-now.mjs <dist/index.js> <标签>
// 产物：_backups/bookmarks-before-<标签>-<时间戳>.html
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const serverPath = process.argv[2];
const label = process.argv[3] || 'e2e';
const bunExe = process.env.BUN_EXE || 'bun';
if (!serverPath) {
  console.error('用法：node _research/backup-now.mjs <dist/index.js> <标签>');
  process.exit(2);
}

const child = spawn(bunExe, [serverPath], { stdio: ['pipe', 'pipe', 'pipe'] });
const pending = new Map();
let buf = '';
let nextId = 1;

child.stdout.setEncoding('utf8');
child.stdout.on('data', (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  }
});

function rpc(method, params) {
  const id = nextId++;
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  return new Promise((resolve, reject) => {
    pending.set(id, resolve);
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error(`timeout ${method}`)); } }, 60000);
  });
}

async function main() {
  await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'backup', version: '0' } });
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

  const r = await rpc('tools/call', { name: 'bookmark_export_html', arguments: {} });
  if (r.result?.isError) throw new Error((r.result.content ?? []).map((c) => c.text).join('\n'));
  const text = (r.result?.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('');
  const data = JSON.parse(text);
  if (!data.html) throw new Error('导出结果里没有 html');

  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const dir = join(process.cwd(), '_backups');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `bookmarks-before-${label}-${stamp}.html`);
  writeFileSync(file, data.html, 'utf-8');
  console.log(`备份完成：${file}（${data.size} 字节）`);
}

main()
  .catch((err) => { console.error(`备份失败：${err.message}`); process.exitCode = 1; })
  .finally(() => child.kill());
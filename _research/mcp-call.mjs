// 通用 MCP 单次调用：node mcp-call.mjs <serverPath> <toolName> [jsonArgs] [outFile]
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const [serverPath, toolName, argsJson, outFile] = process.argv.slice(2);
// 参数可以是 JSON 字面量，也可以用 @路径 指向一个 JSON 文件（绕开 Windows 的引号转义）
const args = argsJson
  ? JSON.parse((argsJson.startsWith('@') ? readFileSync(argsJson.slice(1), 'utf8') : argsJson).replace(/^\uFEFF/, ''))
  : {};
const bunExe = process.env.BUN_EXE || 'bun';

const child = spawn(bunExe, [serverPath], { stdio: ['pipe', 'pipe', 'pipe'] });
const pending = new Map();
let buf = '';
let nextId = 1;
let stderrTail = '';

child.stderr.setEncoding('utf8');
child.stderr.on('data', (d) => { stderrTail = (stderrTail + d).slice(-2000); });

child.stdout.setEncoding('utf8');
child.stdout.on('data', (chunk) => {
  buf += chunk;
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

function send(method, params) {
  const id = nextId++;
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  return new Promise((resolve, reject) => {
    pending.set(id, resolve);
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error('timeout ' + method)); } }, 60000);
  });
}

const run = async () => {
  await send('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'cli', version: '0' } });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const res = await send('tools/call', { name: toolName, arguments: args });
  if (res.error) { console.error('ERROR', JSON.stringify(res.error)); process.exitCode = 1; return; }
  const content = res.result?.content ?? [];
  const text = content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  if (outFile) {
    writeFileSync(outFile, text, 'utf8');
    console.log(`OK ${toolName} -> ${outFile} (${text.length} chars)`);
  } else {
    console.log(text.length > 4000 ? text.slice(0, 4000) + '\n...[truncated]' : text);
  }
};

run()
  .catch((e) => { console.error('FATAL', e.message, stderrTail); process.exitCode = 1; })
  .finally(() => { child.kill(); });
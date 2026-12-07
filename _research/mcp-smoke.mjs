// 直接以 MCP stdio 客户端身份跟服务端对话，不依赖任何客户端
import { spawn } from 'node:child_process';

const serverPath = process.argv[2];
const bunExe = process.env.BUN_EXE || 'bun';
const child = spawn(bunExe, [serverPath], {
  stdio: ['pipe', 'pipe', 'inherit'],
  cwd: process.cwd(),
});

const pending = new Map();
let buf = '';
let nextId = 1;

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
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  }
});

function send(method, params) {
  const id = nextId++;
  const payload = { jsonrpc: '2.0', id, method, params };
  child.stdin.write(JSON.stringify(payload) + '\n');
  return new Promise((resolve, reject) => {
    pending.set(id, resolve);
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error(`timeout: ${method}`)); } }, 15000);
  });
}
function notify(method, params) {
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
}

const run = async () => {
  const init = await send('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'smoke', version: '0.0.0' },
  });
  console.log('SERVER:', JSON.stringify(init.result?.serverInfo ?? init.error));
  notify('notifications/initialized');

  const list = await send('tools/list', {});
  const tools = list.result?.tools ?? [];
  console.log(`TOOLS: ${tools.length}`);
  for (const t of tools) console.log(`  - ${t.name}: ${(t.description ?? '').slice(0, 70)}`);

  return tools.map((t) => t.name);
};

run()
  .then(async (names) => {
    const probe = ['bookmark_count', 'bookmark_get_tree'].filter((n) => names.includes(n));
    for (const name of probe) {
      try {
        const r = await send('tools/call', { name, arguments: name === 'bookmark_get_tree' ? { depth: 2 } : {} });
        const text = r.result?.content?.[0]?.text ?? JSON.stringify(r.error ?? r.result);
        console.log(`\nCALL ${name} ->\n${String(text).slice(0, 1200)}`);
      } catch (e) {
        console.log(`CALL ${name} FAILED: ${e.message}`);
      }
    }
    child.kill();
    process.exit(0);
  })
  .catch((e) => { console.error('FATAL:', e.message); child.kill(); process.exit(1); });
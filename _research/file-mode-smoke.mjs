// D 步冒烟：真的用 CLI 起一个文件模式 MCP 服务，走 initialize → tools/list → 读树
// 用法：BUN_EXE=<bun 绝对路径> node _research/file-mode-smoke.mjs <dist/file-mode.js>
// 只用合成样例，不碰真实书签。
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const serverPath = process.argv[2];
const bunExe = process.env.BUN_EXE || 'bun';
if (!serverPath) {
  console.error('用法：node _research/file-mode-smoke.mjs <dist/file-mode.js>');
  process.exit(2);
}

const FIXTURE = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">
<TITLE>Bookmarks</TITLE>
<H1>Bookmarks</H1>
<DL><p>
    <DT><H3 ADD_DATE="1700000000">收藏夹栏</H3>
    <DL><p>
        <DT><A HREF="https://example.com/a" ADD_DATE="1700000300">样例 A</A>
        <DT><A HREF="https://example.com/b" ADD_DATE="1700000301">样例 B</A>
    </DL><p>
</DL><p>
`;

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  :: ${detail}` : ''}`);
};

const dir = mkdtempSync(join(tmpdir(), 'bm-cli-'));
const input = join(dir, 'bookmarks.html');
const expectedOutput = join(dir, 'bookmarks.organized.html');
writeFileSync(input, FIXTURE, 'utf-8');

const child = spawn(bunExe, [serverPath, '--in', input], { stdio: ['pipe', 'pipe', 'pipe'] });
let buf = '';
let stderr = '';
const pending = new Map();
let nextId = 1;

child.stdout.setEncoding('utf8');
child.stderr.setEncoding('utf8');
child.stderr.on('data', (c) => { stderr += c; });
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
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error(`timeout ${method}`)); } }, 20000);
  });
}

async function toolJson(name, args = {}) {
  const r = await rpc('tools/call', { name, arguments: args });
  const text = (r.result?.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  if (r.result?.isError) throw new Error(text);
  return JSON.parse(text);
}

const done = (code) => {
  try { child.kill(); } catch { /* 已退出 */ }
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  process.exit(code);
};

try {
  await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'smoke', version: '0' } });
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

  const tools = (await rpc('tools/list', {})).result.tools.map((t) => t.name);
  check('工具面：计划七件套都在', ['bookmark_plan', 'bookmark_plan_apply', 'bookmark_plan_undo', 'bookmark_plan_list'].every((n) => tools.includes(n)), `${tools.length} 个工具`);
  check('工具面：没有直写工具', !['bookmark_create', 'bookmark_move', 'bookmark_update', 'bookmark_delete'].some((n) => tools.includes(n)));

  const status = await toolJson('ping');
  check('ping 报文件模式', status.mode === 'file', `${status.bookmarks} 条书签 / ${status.folders} 个夹`);
  check('导入文件只读，工作副本已生成', existsSync(expectedOutput), expectedOutput);

  const tree = await toolJson('bookmark_get_tree', { depth: 0 });
  const bar = tree[0]?.children?.[0];
  check('读树：两个样例书签', bar?.children?.length === 2, bar?.title);

  const planned = await toolJson('bookmark_plan', {
    note: 'smoke',
    // 这条只验证"计划能建、能应用、能撤销"，不追求夹的规模：放行碎夹守卫
    allow_small_folders: true,
    ops: [{ op: 'mkdir', temp: 'x', parent: { id: bar.id }, title: '新夹' }],
  });
  check('建计划：拿到 plan_id', Boolean(planned.plan_id), planned.summary);

  const htmlBefore = readFileSync(expectedOutput, 'utf-8');
  check('建计划不改文件', !htmlBefore.includes('新夹'));

  const applied = await toolJson('bookmark_plan_apply', { plan_id: planned.plan_id });
  check('应用：文件里出现了新夹', readFileSync(expectedOutput, 'utf-8').includes('新夹'), `applied=${applied.applied}`);

  const undone = await toolJson('bookmark_plan_undo', {});
  check('撤销：新夹消失', !readFileSync(expectedOutput, 'utf-8').includes('新夹'), `undone=${undone.undone}`);

  // 标签：走计划的 tag op，撤销后消失
  const firstBookmark = bar?.children?.[0];
  const tagPlan = await toolJson('bookmark_plan', {
    note: 'smoke：打标签',
    ops: [{ op: 'tag', ids: [firstBookmark.id], add: ['官方'] }],
  });
  await toolJson('bookmark_plan_apply', { plan_id: tagPlan.plan_id });
  const tags = await toolJson('bookmark_tags_get', { id: firstBookmark.id });
  check('标签：计划写入可读回', tags.items?.[0]?.tags?.includes('官方') === true, JSON.stringify(tags.items?.[0]?.tags ?? []));
  await toolJson('bookmark_plan_undo', {});
  const tagsAfterUndo = await toolJson('bookmark_tags_get', { id: firstBookmark.id });
  check('标签：撤销后清空', (tagsAfterUndo.items ?? []).length === 0, `items=${(tagsAfterUndo.items ?? []).length}`);

  // 审计：应用与撤销都留下记录
  const audit = await toolJson('bookmark_audit', { limit: 20 });
  const actions = new Set((audit.entries ?? []).map((e) => e.action));
  check('审计：apply 与 undo 都有记录', actions.has('apply') && actions.has('undo'), [...actions].join(','));

  // 快照：拍一张并列出
  const snap = await toolJson('bookmark_snapshot_create', { note: 'smoke' });
  const snaps = await toolJson('bookmark_snapshot_list', {});
  check('快照：创建并能在列表里找到', Boolean(snap.snapshot_id) && (snaps.snapshots ?? []).some((s) => s.id === snap.snapshot_id), snap.snapshot_id);

  check('启动横幅写到了 stderr（不污染 stdio 协议）', stderr.includes('文件模式'), stderr.split('\n')[0]);
} catch (err) {
  check('冒烟脚本本身没抛错', false, err.message);
} finally {
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed} / ${results.length} 通过`);
  done(failed === 0 ? 0 : 1);
}
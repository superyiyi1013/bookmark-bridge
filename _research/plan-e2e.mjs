// B 步验收：在真实书签上跑「校验 → 应用 → 撤销」，并对比结构是否一字不差
import { spawn } from 'node:child_process';

const serverPath = process.argv[2];
const bunExe = process.env.BUN_EXE || 'bun';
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
    let m;
    try { m = JSON.parse(line); } catch { continue; }
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  }
});

function rpc(method, params) {
  const id = nextId++;
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  return new Promise((res, rej) => {
    pending.set(id, res);
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); rej(new Error('timeout ' + method)); } }, 120000);
  });
}

async function tool(name, args = {}) {
  const r = await rpc('tools/call', { name, arguments: args });
  const text = (r.result?.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  return { isError: !!r.result?.isError, text };
}
async function toolJson(name, args = {}) {
  const r = await tool(name, args);
  if (r.isError) return { isError: true, error: r.text };
  try { return { isError: false, data: JSON.parse(r.text) }; } catch { return { isError: false, raw: r.text }; }
}

function canon(tree) {
  const out = [];
  const walk = (nodes, prefix) => {
    for (const n of nodes) {
      if (n.url) out.push(`${prefix}|${n.title}|${n.url}`);
      else {
        const p = prefix ? `${prefix}/${n.title}` : n.title;
        out.push(`${p}/`);
        if (n.children) walk(n.children, p);
      }
    }
  };
  walk(tree, '');
  return out.sort();
}

const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  :: ' + detail : ''}`); };

async function main() {
  await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'e2e', version: '0' } });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

  const c0 = await toolJson('bookmark_count');
  check('握手：读到真实书签数', !c0.isError, `${c0.data?.bookmarks} 条书签 / ${c0.data?.folders} 个夹`);

  const t0 = await toolJson('bookmark_get_tree', { depth: 0 });
  const before = canon(t0.data);
  check('取到完整树', before.length > 300, `${before.length} 个节点`);

  // ---- 验收 ① 不存在的 id → 整批拒绝且零变化 ----
  const bad = await tool('bookmark_plan', {
    ops: [
      { op: 'move', ids: ['999999999'], parent: { path: '收藏夹栏' } },
    ],
    note: '故意用不存在的 id',
  });
  check('① 非法计划被拒绝', bad.isError === true, bad.text.split('\n')[0]);

  const c1 = await toolJson('bookmark_count');
  const t1 = await toolJson('bookmark_get_tree', { depth: 0 });
  const afterBad = canon(t1.data);
  check('① 拒绝后书签零变化', JSON.stringify(canon(t0.data)) === JSON.stringify(afterBad) && c1.data?.bookmarks === c0.data?.bookmarks,
    `${c1.data?.bookmarks} 条 / ${c1.data?.folders} 个夹`);

  // ---- 混合计划：一条合法一条非法，也必须整批拒绝 ----
  const mixed = await tool('bookmark_plan', {
    ops: [
      { op: 'mkdir', temp: 'x', parent: { path: '收藏夹栏' }, title: '不该被创建的夹' },
      { op: 'move', ids: ['888888888'], parent: { temp: 'x' } },
    ],
    note: '半合法',
  });
  check('① 半合法计划同样整批拒绝', mixed.isError === true, mixed.text.split('\n')[0]);

  // ---- 找两个真实书签 ----
  const tree = t0.data;
  const bar = tree[0]?.children?.[0]; // 收藏夹栏
  const srcFolder = (bar?.children ?? []).find((f) => f.title === '综合资源') ?? (bar?.children ?? []).find((f) => f.children?.length >= 2);
  if (!srcFolder) { check('找到源文件夹', false); return; }
  const list = await toolJson('bookmark_list', { folder_id: srcFolder.id, limit: 3 });
  const items = (list.data?.items ?? list.data ?? []).filter((x) => x.url).slice(0, 2);
  check('定位到真实书签', items.length === 2, items.map((i) => i.title).join(' / '));

  // ---- 合法计划：建夹 + 移入两条 ----
  const folderName = `AI验收夹-${Date.now().toString(36)}`;
  const mk = await tool('bookmark_plan', {
    // 只放 2 条：放行"碎夹"守卫（默认 <3 条会拒绝，那是给 agent 用的防呆规则）
    allow_small_folders: true,
    ops: [
      { op: 'mkdir', temp: 'f1', parent: { path: '收藏夹栏' }, title: folderName },
      { op: 'move', ids: items.map((i) => i.id), parent: { temp: 'f1' } },
    ],
    note: 'B 步验收：建夹并移入两条',
  });
  check('合法计划通过校验', mk.isError === false, mk.isError ? mk.text.split('\n')[0] : mk.text.slice(0, 120).replace(/\s+/g, ' '));

  let planId = null;
  if (!mk.isError) planId = JSON.parse(mk.text).plan_id;

  const ap = await toolJson('bookmark_plan_apply', { plan_id: planId });
  check('计划应用成功', !ap.isError, ap.isError ? ap.error : `applied=${ap.data?.applied} undo_id=${ap.data?.undo_id}`);

  const t2 = await toolJson('bookmark_get_tree', { depth: 0 });
  const after = canon(t2.data);
  const folderCreated = after.some((l) => l.startsWith(`收藏夹栏/${folderName}/`) || l === `收藏夹栏/${folderName}/`);
  check('书签真的动了', JSON.stringify(after) !== JSON.stringify(before) && folderCreated, folderCreated ? '新夹已出现' : '没找到新夹');

  // ---- 验收 ② 撤销后完全复原 ----
  const un = await toolJson('bookmark_plan_undo', {});
  check('撤销执行成功', !un.isError, un.isError ? un.error : `restored_ops=${un.data?.restored_ops}`);

  const t3 = await toolJson('bookmark_get_tree', { depth: 0 });
  const restored = canon(t3.data);
  const identical = JSON.stringify(restored) === JSON.stringify(before);
  check('② 撤销后结构与执行前完全一致', identical,
    identical ? `${restored.length} 个节点逐条相同` : `差异 ${restored.length} vs ${before.length}\n${firstDiff(before, restored)}`);

  const cEnd = await toolJson('bookmark_count');
  check('② 计数也回到原值', cEnd.data?.bookmarks === c0.data?.bookmarks && cEnd.data?.folders === c0.data?.folders,
    `${cEnd.data?.bookmarks}/${cEnd.data?.folders} vs ${c0.data?.bookmarks}/${c0.data?.folders}`);

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n===== ${failed === 0 ? '全部通过' : failed + ' 项失败'} (${results.length - failed}/${results.length}) =====`);
}

function firstDiff(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] !== b[i]) return `  期望: ${b[i] ?? '(无)'}\n  实际: ${a[i] ?? '(无)'}`;
  }
  return '';
}

main().catch((e) => { console.error('FATAL', e.message); })
  .finally(() => child.kill());
// 危险操作验收：三个曾经"绕过计划、不可撤销"的工具，现在是否真的可撤销。
//
// 跑法（在仓库根）：
//   $env:BUN_EXE = 'C:\Users\11236\AppData\Roaming\npm\node_modules\bun\bin\bun.exe'
//   node _research\danger-e2e.mjs _research\wickes1\apps\mcp-server\dist\index.js
//
// 前提：扩展已重建并在 edge://extensions 重载；跑前建议先 bookmark_export_html 备份。
// 本脚本只操作 收藏夹栏/id=1 下的临时区 "zzz-危险操作验收"，每个用例都会撤销回原状，
// 收尾删除临时区，跑完不在用户书签里留任何东西。
import { spawn } from 'node:child_process';

const serverPath = process.argv[2];
const bunExe = process.env.BUN_EXE || 'bun';
const child = spawn(bunExe, [serverPath], { stdio: ['pipe', 'pipe', 'pipe'] });

const TEMP_TITLE = 'zzz-危险操作验收';
const BAR_ID = '1'; // 收藏夹栏
const URL_A = 'https://danger-e2e.test/a';
const URL_B = 'https://danger-e2e.test/b';
const URL_DUP = 'https://danger-e2e.test/dup';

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

// ---------------- 树查询 ----------------
function findNode(nodes, pred) {
  for (const n of nodes ?? []) {
    if (pred(n)) return n;
    if (n.children) {
      const hit = findNode(n.children, pred);
      if (hit) return hit;
    }
  }
  return null;
}
function findFolder(tree, title) {
  return findNode(tree, (n) => !n.url && n.title === title);
}
// 只在某个父文件夹的子树里找：避免撞上用户本来就有的同名夹
function findUnder(tree, parentId, title) {
  const parent = findNode(tree, (n) => n.id === parentId);
  if (!parent) return null;
  return findFolder(parent.children ?? [], title);
}
function bookmarksUnder(folder) {
  return (folder?.children ?? []).filter((c) => c.url);
}
async function tree() {
  const r = await toolJson('bookmark_get_tree', { depth: 0 });
  if (r.isError) throw new Error(r.error);
  return r.data;
}

// ---------------- 断言 ----------------
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  :: ' + detail : ''}`);
};

// 用计划在 parentId 下建「一个夹 + 若干书签」，并立刻应用
async function createFolderWithBookmarks(parentId, folderTitle, bookmarks) {
  const ops = [{ op: 'mkdir', temp: 'f', parent: { id: parentId }, title: folderTitle }];
  bookmarks.forEach((b, i) => {
    ops.push({ op: 'create', temp: `b${i}`, parent: { temp: 'f' }, title: b[0], url: b[1] });
  });
  const mk = await toolJson('bookmark_plan', { allow_small_folders: true, ops, note: `danger-e2e：建 ${folderTitle}` });
  if (mk.isError) throw new Error(`建计划失败：${mk.error}`);
  const ap = await toolJson('bookmark_plan_apply', { plan_id: mk.data.plan_id });
  if (ap.isError) throw new Error(`应用计划失败：${ap.error}`);
  const folder = findUnder(await tree(), parentId, folderTitle);
  if (!folder) throw new Error(`建好后找不到文件夹 "${folderTitle}"`);
  return folder;
}

async function makeFolder(parentId, title) {
  const mk = await toolJson('bookmark_plan', {
    // 验收用的夹通常只有 1-2 条：放行"碎夹"守卫
    allow_small_folders: true,
    ops: [{ op: 'mkdir', temp: 'f', parent: { id: parentId }, title }],
    note: `danger-e2e：建 ${title}`,
  });
  if (mk.isError) throw new Error(`建计划失败：${mk.error}`);
  const ap = await toolJson('bookmark_plan_apply', { plan_id: mk.data.plan_id });
  if (ap.isError) throw new Error(`应用计划失败：${ap.error}`);
  const folder = findUnder(await tree(), parentId, title);
  if (!folder) throw new Error(`建好后找不到文件夹 "${title}"`);
  return folder;
}

async function addBookmark(folderId, title, url) {
  const mk = await toolJson('bookmark_plan', {
    ops: [{ op: 'create', temp: 'b', parent: { id: folderId }, title, url }],
    note: `danger-e2e：加书签 ${title}`,
  });
  if (mk.isError) throw new Error(`建计划失败：${mk.error}`);
  const ap = await toolJson('bookmark_plan_apply', { plan_id: mk.data.plan_id });
  if (ap.isError) throw new Error(`应用计划失败：${ap.error}`);
}

// ---------------- 主流程 ----------------
let tempId = null;
let baseline = null;

async function main() {
  await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'danger-e2e', version: '0' } });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

  // 0) 清掉上次中途失败可能留下的临时区
  let t = await tree();
  const stale = findUnder(t, BAR_ID, TEMP_TITLE);
  if (stale) {
    const r = await toolJson('bookmark_delete_folder', { id: stale.id, confirm: true });
    check('0) 清掉上次残留的临时区', !r.isError, r.isError ? String(r.error).split('\n')[0] : `undo_id=${r.data?.undo_id}`);
  }

  const before = await toolJson('bookmark_count');
  check('0) 握手：读到真实书签', !before.isError, `${before.data?.bookmarks} 条书签 / ${before.data?.folders} 个夹`);
  if (!before.isError) baseline = { bookmarks: before.data?.bookmarks, folders: before.data?.folders };

  // 0) 建临时区
  const mkTemp = await toolJson('bookmark_plan', {
    allow_small_folders: true,
    ops: [{ op: 'mkdir', temp: 'zzz', parent: { id: BAR_ID }, title: TEMP_TITLE }],
    note: 'danger-e2e：临时区',
  });
  check('0) 临时区计划通过', !mkTemp.isError, mkTemp.isError ? String(mkTemp.error).split('\n')[0] : mkTemp.data?.plan_id);
  if (mkTemp.isError) throw new Error('临时区计划被拒，后续无法进行');
  const apTemp = await toolJson('bookmark_plan_apply', { plan_id: mkTemp.data.plan_id });
  check('0) 临时区已创建', !apTemp.isError, apTemp.isError ? String(apTemp.error).split('\n')[0] : `undo_id=${apTemp.data?.undo_id}`);
  tempId = findUnder(await tree(), BAR_ID, TEMP_TITLE)?.id ?? null;
  check('0) 定位到临时区', !!tempId, tempId ?? '(没找到)');
  if (!tempId) throw new Error('临时区创建失败');

  // ================= 1) 递归删文件夹 =================
  const f1 = await createFolderWithBookmarks(tempId, '待删夹', [
    ['危险一条', URL_A],
    ['危险二条', URL_B],
  ]);
  check('1) 已建夹 + 2 条书签', bookmarksUnder(f1).length === 2, `id=${f1.id}`);

  // 1a) 不带 confirm：只出计划，不改书签
  const preview = await toolJson('bookmark_delete_folder', { id: f1.id });
  const stillThere = !!findUnder(await tree(), tempId, '待删夹');
  check(
    '1a) 未 confirm 只建计划、书签未变',
    !preview.isError && !!preview.data?.plan_id && stillThere,
    preview.isError ? String(preview.error).split('\n')[0] : `plan_id=${preview.data?.plan_id} 仍在=${stillThere}`,
  );

  // 1b) confirm：执行删除
  const del = await toolJson('bookmark_delete_folder', { id: f1.id, confirm: true });
  check(
    '1b) 删除执行成功并返回 undo_id',
    !del.isError && !!del.data?.undo_id && del.data?.applied > 0,
    del.isError ? String(del.error).split('\n')[0] : `applied=${del.data?.applied} deletedItems=${del.data?.deletedItems} undo_id=${del.data?.undo_id}`,
  );
  check('1c) 删除后查不到该夹', !findUnder(await tree(), tempId, '待删夹'));

  // 1d) 撤销 → 夹子与两条内容回来
  const undo1 = await toolJson('bookmark_plan_undo', { undo_id: del.data?.undo_id });
  check('1d) 撤销成功', !undo1.isError, undo1.isError ? String(undo1.error).split('\n')[0] : `restored_ops=${undo1.data?.restored_ops}`);
  const back1 = findUnder(await tree(), tempId, '待删夹');
  check('1e) 撤销后夹子回来了', !!back1, back1?.id ?? '(没回来)');
  check('1f) 撤销后 2 条内容也回来了', bookmarksUnder(back1).length === 2, `${bookmarksUnder(back1).length} 条`);

  // ================= 2) 合并文件夹（删源） =================
  const src = await createFolderWithBookmarks(tempId, '汇合A', [['A 专属', URL_A]]);
  const dst = await createFolderWithBookmarks(tempId, '汇合B', [['B 专属', URL_B]]);
  check('2) 已建 A/B 两个夹，各 1 条', bookmarksUnder(src).length === 1 && bookmarksUnder(dst).length === 1);

  const merge = await toolJson('bookmark_merge_folders', {
    source_id: src.id,
    target_id: dst.id,
    delete_source: true,
    confirm: true,
  });
  check(
    '2a) 合并执行成功并返回 undo_id',
    !merge.isError && !!merge.data?.undo_id && merge.data?.source_deleted === true,
    merge.isError ? String(merge.error).split('\n')[0] : `moved=${merge.data?.moved} source_deleted=${merge.data?.source_deleted} undo_id=${merge.data?.undo_id}`,
  );

  let t2 = await tree();
  check('2b) 源夹 A 已不存在', !findUnder(t2, tempId, '汇合A'));
  check('2c) 书签都进了 B（2 条）', bookmarksUnder(findUnder(t2, tempId, '汇合B')).length === 2, `${bookmarksUnder(findUnder(t2, tempId, '汇合B')).length} 条`);

  const undo2 = await toolJson('bookmark_plan_undo', { undo_id: merge.data?.undo_id });
  check('2d) 撤销成功', !undo2.isError, undo2.isError ? String(undo2.error).split('\n')[0] : `restored_ops=${undo2.data?.restored_ops}`);
  t2 = await tree();
  const backA = findUnder(t2, tempId, '汇合A');
  check('2e) 撤销后 A 回来了', !!backA);
  check('2f) A 里的书签也回来了（1 条）', bookmarksUnder(backA).length === 1, `${bookmarksUnder(backA).length} 条`);
  check('2g) B 回到 1 条', bookmarksUnder(findUnder(t2, tempId, '汇合B')).length === 1, `${bookmarksUnder(findUnder(t2, tempId, '汇合B')).length} 条`);

  // ================= 3) 同 URL 去重 =================
  const dup = await makeFolder(tempId, '去重夹');
  await addBookmark(dup.id, '重复一', URL_DUP);
  await addBookmark(dup.id, '重复二', URL_DUP);
  check('3) 已建夹 + 2 条同 URL 书签', bookmarksUnder(findUnder(await tree(), tempId, '去重夹')).length === 2);

  const dedupe = await toolJson('bookmark_deduplicate', { folder_id: dup.id, confirm: true });
  check(
    '3a) 去重执行成功并返回 undo_id',
    !dedupe.isError && !!dedupe.data?.undo_id && dedupe.data?.removed === 1,
    dedupe.isError ? String(dedupe.error).split('\n')[0] : `removed=${dedupe.data?.removed} undo_id=${dedupe.data?.undo_id}`,
  );
  check('3b) 只剩 1 条', bookmarksUnder(findUnder(await tree(), tempId, '去重夹')).length === 1, `${bookmarksUnder(findUnder(await tree(), tempId, '去重夹')).length} 条`);

  const undo3 = await toolJson('bookmark_plan_undo', { undo_id: dedupe.data?.undo_id });
  check('3c) 撤销成功', !undo3.isError, undo3.isError ? String(undo3.error).split('\n')[0] : `restored_ops=${undo3.data?.restored_ops}`);
  check('3d) 撤销后又变回 2 条', bookmarksUnder(findUnder(await tree(), tempId, '去重夹')).length === 2, `${bookmarksUnder(findUnder(await tree(), tempId, '去重夹')).length} 条`);
}

// 收尾：删掉临时区（这一步刻意不撤销——目的是不留残留）
async function cleanupTemp() {
  if (!tempId) return;
  const current = await tree().catch(() => null);
  if (!current) return;
  const temp = findNode(current, (n) => n.id === tempId) ?? findUnder(current, BAR_ID, TEMP_TITLE);
  if (!temp) {
    console.log('PASS  4) 临时区已不存在（无需清理）');
    return;
  }
  const r = await toolJson('bookmark_delete_folder', { id: temp.id, confirm: true });
  check('4) 临时区已删除', !r.isError, r.isError ? String(r.error).split('\n')[0] : `deletedItems=${r.data?.deletedItems} undo_id=${r.data?.undo_id}`);
}

async function report() {
  const t = await tree().catch(() => null);
  if (t) check('4) 收藏夹栏下无残留', !findUnder(t, BAR_ID, TEMP_TITLE));
  const after = await toolJson('bookmark_count').catch(() => null);
  if (after && !after.isError && baseline) {
    const same = after.data?.bookmarks === baseline.bookmarks && after.data?.folders === baseline.folders;
    check(
      '4) 书签计数回到基线',
      same,
      `${after.data?.bookmarks}/${after.data?.folders} vs ${baseline.bookmarks}/${baseline.folders}`,
    );
  }
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n===== ${failed === 0 ? '全部通过' : failed + ' 项失败'} (${results.length - failed}/${results.length}) =====`);
}

(async () => {
  try {
    await main();
  } catch (e) {
    console.error('FATAL', e.message);
    results.push({ name: 'FATAL', ok: false, detail: e.message });
  } finally {
    await cleanupTemp().catch((e) => console.error('清理失败，请手动检查临时区：', e.message));
    await report().catch(() => {});
    child.kill();
  }
})();
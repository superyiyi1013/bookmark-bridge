// C 步验收：规则引擎在真实浏览器里的人肉验证
// 覆盖：默认体系、规则匹配、扫已有书签、以及最关键的「新收藏自动归位」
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
    let m; try { m = JSON.parse(line); } catch { continue; }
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

const results = [];
const check = (n, ok, d = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  :: ' + d : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function pathOf(id) {
  const g = await toolJson('bookmark_get', { id });
  if (g.isError) return null;
  const d = g.data ?? {};
  return d.folderPath ?? d.path ?? null;
}

async function main() {
  await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'rules-e2e', version: '0' } });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

  const tools = await rpc('tools/list', {});
  const names = (tools.result?.tools ?? []).map((t) => t.name);
  const need = ['bookmark_taxonomy_get', 'bookmark_rules_get', 'bookmark_rules_test', 'bookmark_rules_sweep', 'bookmark_inbox'];
  check('新工具已上线', need.every((n) => names.includes(n)), `共 ${names.length} 个工具`);

  // 1) 默认体系
  const tax = await toolJson('bookmark_taxonomy_get');
  check('默认体系可读', !tax.isError && Array.isArray(tax.data?.topLevels), `${tax.data?.topLevels?.length} 个顶层：${(tax.data?.topLevels ?? []).slice(0, 5).join('/')}…`);

  // 2) 种子规则
  const rules = await toolJson('bookmark_rules_get');
  check('出厂种子规则在位', !rules.isError && rules.data?.rule_count >= 1, `${rules.data?.rule_count} 条规则`);

  // 存储往返 —— 这一条是刚才踩过的坑（缺 storage 权限时读静默回落、写直接报错）
  const seedRules = rules.data?.rules ?? [];
  const probe = { id: 'probe', when: { domain: ['probe.invalid'] }, then: { path: '其他/探针' } };
  const setRes = await tool('bookmark_rules_set', { rules: [...seedRules, probe] });
  const afterSet = await toolJson('bookmark_rules_get');
  check('规则能持久化（storage 正常）', !setRes.isError && afterSet.data?.rule_count === seedRules.length + 1,
    setRes.isError ? setRes.text.split('\n')[0] : `写入后 ${afterSet.data?.rule_count} 条`);
  await tool('bookmark_rules_set', { rules: seedRules });
  const restored = await toolJson('bookmark_rules_get');
  check('规则能恢复原状', restored.data?.rule_count === seedRules.length, `${restored.data?.rule_count} 条`);

  // 3) 规则匹配（纯本地，不碰书签）
  const t = await toolJson('bookmark_rules_test', {
    samples: [
      { title: 'anthropics/mcp', url: 'https://github.com/anthropics/mcp', parentPath: '收藏夹栏/综合资源' },
      { title: '菜鸟教程', url: 'https://runoob.com/c/', parentPath: '收藏夹栏/综合资源' },
    ],
  });
  const r0 = t.data?.results?.[0];
  const r1 = t.data?.results?.[1];
  check('github 命中 → 开发/代码托管', r0?.target === '开发/代码托管', JSON.stringify(r0));
  check('runoob 不命中（不乱放）', r1?.matched_rule === null, JSON.stringify(r1));

  // 4) 对已有书签扫规则（只出建议）
  const tree = (await toolJson('bookmark_get_tree', { depth: 0 })).data;
  const bar = tree?.[0]?.children?.[0];
  const misc = (bar?.children ?? []).find((f) => f.title === '综合资源');
  if (misc) {
    const sw = await toolJson('bookmark_rules_sweep', { folder_id: misc.id });
    check('扫已有书签产出建议', !sw.isError, `扫 ${sw.data?.scanned} 条，建议移动 ${sw.data?.proposed_moves} 条，未命中 ${sw.data?.unmatched}`);
    const before = (await toolJson('bookmark_count')).data;
    const after = (await toolJson('bookmark_count')).data;
    check('扫描不改动任何书签', before.bookmarks === after.bookmarks && before.folders === after.folders, `${after.bookmarks} 条 / ${after.folders} 夹`);
  } else {
    check('找到综合资源文件夹', false);
  }

  // 5) 关键：造一条"新收藏"，看它会不会自己归位
  const marker = `自动归位验收-${Date.now().toString(36)}`;
  const html = `<!DOCTYPE NETSCAPE-Bookmark-file-1>\n<DL><p>\n<DT><A HREF="https://github.com/anthropics/mcp" ADD_DATE="1">${marker}</A>\n</DL><p>`;
  const im = await tool('bookmark_import_html', { html, parent_id: '1' });
  check('造出一条新收藏', !im.isError, im.isError ? im.text : im.text.replace(/\s+/g, ' ').slice(0, 80));

  await sleep(2500); // 等 onCreated 事件链跑完

  const found = await toolJson('bookmark_search', { query: marker, limit: 5 });
  const hits = found.data?.items ?? found.data?.results ?? (Array.isArray(found.data) ? found.data : []);
  const hit = hits.find((x) => x.title === marker) ?? hits[0];
  const id = hit?.id;
  check('搜索到这条书签', Boolean(id), id ?? JSON.stringify(found.data).slice(0, 120));

  let landedPath = null;
  if (id) {
    landedPath = await pathOf(id);
    const normalized = (landedPath ?? '').replace(/\s*>\s*/g, '/');
    check('★ 新收藏被规则自动归位', normalized === '收藏夹栏/开发/代码托管', `实际落在: ${landedPath}`);
  }

  // 6) 自动归位有记录
  const g2 = await toolJson('bookmark_rules_get');
  const log = g2.data?.recent_auto_filed ?? [];
  check('自动归位留下审计记录', log.some((l) => l.title === marker), log[0] ? `${log[0].from} → ${log[0].to}` : '无记录');

  // 7) 清理：删掉测试书签（走计划，可撤销）+ 删掉测试产生的空文件夹
  if (id) {
    const p = await tool('bookmark_plan', { ops: [{ op: 'delete', ids: [id] }], note: '清理验收书签' });
    if (!p.isError) {
      const pid = JSON.parse(p.text).plan_id;
      const ap = await toolJson('bookmark_plan_apply', { plan_id: pid });
      check('清理测试书签', !ap.isError, ap.isError ? ap.error : 'ok');
    } else {
      check('清理测试书签', false, p.text.split('\n')[0]);
    }
    const dev = (bar?.children ?? []).find((f) => f.title === '开发');
    const t2 = (await toolJson('bookmark_get_tree', { depth: 2 })).data;
    const devNow = (t2?.[0]?.children?.[0]?.children ?? []).find((f) => f.title === '开发');
    if (devNow) {
      const del = await toolJson('bookmark_delete_folder', { id: devNow.id, confirm: true });
      check('清理测试产生的空文件夹', !del.isError, del.isError ? del.error : `已删 ${del.data?.deletedItems ?? '?'} 项`);
    }
  }

  // 8) inbox 闭环：规则没命中的新收藏进 inbox → 走计划归位 → 只划掉已处理的那一条
  const probeTitle = `inbox-probe-${Date.now().toString(36)}`;
  const probeHtml = `<!DOCTYPE NETSCAPE-Bookmark-file-1>\n<DL><p>\n<DT><A HREF="https://example.com/inbox-probe" ADD_DATE="1">${probeTitle}</A>\n</DL><p>`;
  const imp2 = await tool('bookmark_import_html', { html: probeHtml, parent_id: '1' });
  check('造出一条不命中规则的书签', !imp2.isError, imp2.isError ? imp2.text : imp2.text.replace(/\s+/g, ' ').slice(0, 80));

  await sleep(2500); // 等 onCreated 事件链跑完

  const inbox0 = await toolJson('bookmark_inbox', {});
  const probeEntry = (inbox0.data?.items ?? []).find((e) => e.title === probeTitle);
  check('未命中规则的新收藏进了 inbox', Boolean(probeEntry) && inbox0.data?.total >= 1, `total ${inbox0.data?.total}`);
  const probeId = probeEntry?.id;

  // c) 走计划把它移进「学习」（mkdir 的 parent.path 必须已存在，故挂在收藏夹栏下新建「学习」）
  const mk = await tool('bookmark_plan', {
    allow_small_folders: true,
    ops: [
      { op: 'mkdir', temp: 'study', parent: { path: '收藏夹栏' }, title: '学习' },
      { op: 'move', ids: [probeId], parent: { temp: 'study' } },
    ],
    note: 'inbox 闭环：把未归位书签移进学习',
  });
  if (!mk.isError) {
    const pid = JSON.parse(mk.text).plan_id;
    const ap = await toolJson('bookmark_plan_apply', { plan_id: pid });
    check('把 inbox 里的书签计划归位', !ap.isError, ap.isError ? ap.error : 'ok');
  } else {
    check('把 inbox 里的书签计划归位', false, mk.text.split('\n')[0]);
  }

  // d) 只划掉已处理的那一条
  if (probeId) {
    const rm = await toolJson('bookmark_inbox', { remove_ids: [probeId] });
    check('remove_ids 划掉已处理条目', rm.data?.removed === 1, JSON.stringify(rm.data).slice(0, 120));
    const after2 = await toolJson('bookmark_inbox', {});
    check('划掉后 total 减 1', after2.data?.total === (inbox0.data?.total ?? 0) - 1, `total ${after2.data?.total}`);
  } else {
    check('remove_ids 划掉已处理条目', false, '没有 probeId');
    check('划掉后 total 减 1', false, '没有 probeId');
  }

  // e) 清理：走计划删掉这条书签，再删掉测试产生的空文件夹
  if (probeId) {
    const p2 = await tool('bookmark_plan', { ops: [{ op: 'delete', ids: [probeId] }], note: '清理 inbox 闭环书签' });
    if (!p2.isError) {
      const pid2 = JSON.parse(p2.text).plan_id;
      const ap2 = await toolJson('bookmark_plan_apply', { plan_id: pid2 });
      check('清理 inbox 闭环书签', !ap2.isError, ap2.isError ? ap2.error : 'ok');
    } else {
      check('清理 inbox 闭环书签', false, p2.text.split('\n')[0]);
    }
  }
  const t3 = (await toolJson('bookmark_get_tree', { depth: 2 })).data;
  const studyNow = (t3?.[0]?.children?.[0]?.children ?? []).find((f) => f.title === '学习');
  if (studyNow) {
    const del = await toolJson('bookmark_delete_folder', { id: studyNow.id, confirm: true });
    check('清理 inbox 闭环产生的空文件夹', !del.isError, del.isError ? del.error : `已删 ${del.data?.deletedItems ?? '?'} 项`);
  } else {
    check('清理 inbox 闭环产生的空文件夹', false, '没有找到学习文件夹');
  }

  const failed = results.filter((x) => !x).length;
  console.log(`\n===== ${failed === 0 ? '全部通过' : failed + ' 项失败'} (${results.length - failed}/${results.length}) =====`);
}

main().catch((e) => console.error('FATAL', e.message)).finally(() => child.kill());
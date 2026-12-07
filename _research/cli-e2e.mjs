// P1 验收：bm CLI 走文件模式（不需要扩展），验证 status/ls/plan/apply/undo/export/audit
// 用法：BUN_EXE=<bun 绝对路径> node _research/cli-e2e.mjs <dist/cli.js>
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const cliPath = process.argv[2];
const bunExe = process.env.BUN_EXE || 'bun';
if (!cliPath) {
  console.error('用法：node _research/cli-e2e.mjs <dist/cli.js>');
  process.exit(2);
}

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  :: ${detail}` : ''}`);
};

const FIXTURE = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">
<TITLE>Bookmarks</TITLE>
<H1>Bookmarks</H1>
<DL><p>
    <DT><H3 ADD_DATE="1700000000">收藏夹栏</H3>
    <DL><p>
        <DT><H3 ADD_DATE="1700000100">开发</H3>
        <DL><p>
            <DT><A HREF="https://github.com/a" ADD_DATE="1700000300">仓库 A</A>
            <DT><A HREF="https://github.com/b" ADD_DATE="1700000301">仓库 B</A>
            <DT><A HREF="https://example.com/x" ADD_DATE="1700000302">示例</A>
        </DL><p>
        <DT><A HREF="https://loose.test/one" ADD_DATE="1700000303">散落的书签</A>
        </DL><p>
    </DL><p>
</DL><p>
`;

function run(args, cwd) {
  return new Promise((resolve) => {
    const child = spawn(bunExe, [cliPath, ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    child.on('close', (code) => resolve({ code, out, err }));
  });
}

const dir = mkdtempSync(join(tmpdir(), 'bm-cli-e2e-'));
const input = join(dir, 'bookmarks.html');
const planFile = join(dir, 'plan.json');
writeFileSync(input, FIXTURE, 'utf-8');

const base = ['--file', input];

try {
  // 1. status
  const status = await run([...base, 'status'], dir);
  check('status 报文件模式', status.code === 0 && status.out.includes('模式：文件'), status.out.trim().split('\n')[0]);
  check('status 显示计数', /书签：\d+ 条/.test(status.out), (status.out.match(/书签：\d+ 条/) ?? [''])[0]);

  // 2. ls
  const ls = await run([...base, 'ls'], dir);
  check('ls 列出根夹', ls.code === 0 && ls.out.includes('收藏夹栏'), ls.out.trim().split('\n')[1] ?? '');

  // 3. 找书签 id（用 --json tree）
  const treeRes = await run([...base, 'tree', '--depth', '0', '--json'], dir);
  let tree;
  try {
    tree = JSON.parse(treeRes.out);
  } catch {
    tree = [];
  }
  const bar = tree[0]?.children?.[0];
  const dev = bar?.children?.[0];
  const bookmark = dev?.children?.[0];
  check('tree --json 可解析', Boolean(bookmark?.id), `${bookmark?.title ?? '?'} id=${bookmark?.id ?? '?'}`);

  // 4. 建计划（放行小夹）→ 打印 plan_id
  writeFileSync(
    planFile,
    JSON.stringify({
      note: 'CLI 验收：建一个小夹并移入一条',
      allow_small_folders: true,
      ops: [
        { op: 'mkdir', temp: 'ai', parent: { id: bar?.id }, title: 'CLI 夹' },
        { op: 'move', ids: [bookmark?.id], parent: { temp: 'ai' } },
      ],
    }),
    'utf-8',
  );
  const planRes = await run([...base, 'plan', '-f', planFile], dir);
  const planId = /应用：bm apply (\S+)/.exec(planRes.out)?.[1];
  check('plan 预览成功并给出 plan_id', planRes.code === 0 && Boolean(planId), planId ?? planRes.err.trim());

  // 5. apply
  const applyRes = await run([...base, 'apply', planId], dir);
  check('apply 成功', applyRes.code === 0, applyRes.err.trim().split('\n')[0]);
  check('工作副本里出现了新夹', readFileSync(join(dir, 'bookmarks.organized.html'), 'utf-8').includes('CLI 夹'));

  // 6. undo
  const undoRes = await run([...base, 'undo'], dir);
  check('undo 成功', undoRes.code === 0, undoRes.err.trim().split('\n')[0]);
  check('撤销后新夹消失', !readFileSync(join(dir, 'bookmarks.organized.html'), 'utf-8').includes('CLI 夹'));

  // 7. migrate（文件模式没有体系存储，直接给 --top-levels）
  const migrateRes = await run([...base, 'migrate', '--top-levels', '学习,开发,其他', '--catch-all', '其他', '--confirm', '--json'], dir);
  let migrate = null;
  try { migrate = JSON.parse(migrateRes.out); } catch { /* 报错时会走下面 */ }
  const migratedFile = readFileSync(join(dir, 'bookmarks.organized.html'), 'utf-8');
  check('migrate 把规则判不了的书签收进兜底分类',
    migrateRes.code === 0 && migrate?.stats?.movedToCatchAll === 1 && migratedFile.includes('其他'),
    migrate ? JSON.stringify(migrate.stats) : migrateRes.err.trim().split('\n')[0]);

  // 8. export
  const out2 = join(dir, 'exported.html');
  const exportRes = await run([...base, 'export', '-o', out2], dir);
  check('export 写文件', exportRes.code === 0 && existsSync(out2) && readFileSync(out2, 'utf-8').includes('仓库 A'), exportRes.err.trim());

  // 9. audit
  const auditRes = await run([...base, 'audit', '--json'], dir);
  let audit;
  try {
    audit = JSON.parse(auditRes.out);
  } catch {
    audit = null;
  }
  const actions = (audit?.entries ?? []).map((e) => e.action);
  check('audit 有 apply 与 undo', actions.includes('apply') && actions.includes('undo'), actions.join(','));

  // 10. 未知命令给出用法而不是崩
  const bad = await run([...base, 'nonsense'], dir);
  check('未知命令非零退出且给用法', bad.code !== 0 && bad.err.includes('不认识的命令'));
} finally {
  rmSync(dir, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`} (${results.length - failed}/${results.length})`);
process.exit(failed === 0 ? 0 : 1);
#!/usr/bin/env node
/**
 * 项目进度自检 —— 进度不靠"记忆"，靠测。
 *
 * 用法：node scripts/status.mjs
 *
 * 这个脚本回答两个问题：
 *   1. 代码现在是不是好的（测试、构建、工具面）
 *   2. 环境是不是接通的（注册、连接、备份）
 *
 * 它不回答"设计上想做什么"——那在 DESIGN.md；也不替人做决定。
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import net from 'node:net';

const ROOT = process.cwd();
const FORK = join(ROOT, '_research', 'wickes1');
const BUN = process.env.BUN_EXE || 'bun';
const EXT = join(FORK, 'apps', 'extension', '.output', 'chrome-mv3');
const SRV = join(FORK, 'apps', 'mcp-server', 'dist', 'index.js');
const SRV_FILE = join(FORK, 'apps', 'mcp-server', 'dist', 'file-mode.js');

const rows = [];
const add = (group, name, ok, detail) => rows.push({ group, name, ok, detail });

function sh(cmd, args, cwd = ROOT) {
  try {
    return { ok: true, out: execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 180000 }) };
  } catch (err) {
    return { ok: false, out: `${err.stdout ?? ''}${err.stderr ?? ''}`.slice(-4000) };
  }
}

function mtime(p) {
  try { return statSync(p).mtime.toISOString().replace('T', ' ').slice(0, 19); } catch { return null; }
}

// ---------- 1. 测试 ----------
{
  // bun test 把结果写到 stderr，必须两个流都收
  const r = spawnSync(BUN, ['test'], { cwd: FORK, encoding: 'utf8', timeout: 180000 });
  const text = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  const pass = Number((text.match(/(\d+)\s+pass/) ?? [])[1] ?? -1);
  const fail = Number((text.match(/(\d+)\s+fail/) ?? [])[1] ?? -1);
  add('代码', '单元测试', fail === 0 && pass > 0, pass >= 0 ? `${pass} 通过 / ${fail} 失败` : '无法解析测试输出');
}

// ---------- 2. 类型检查 ----------
for (const pkg of ['mcp-server', 'extension']) {
  const r = sh(BUN, ['x', 'tsc', '-p', `apps/${pkg}/tsconfig.json`, '--noEmit'], FORK);
  add('代码', `${pkg} 类型检查`, r.ok && !/error TS/.test(r.out), r.ok && !/error TS/.test(r.out) ? 'clean' : '有错误');
}

// ---------- 3. 构建产物 ----------
{
  const m = join(EXT, 'manifest.json');
  add('构建', '扩展产物', existsSync(m), existsSync(m) ? `${mtime(m)} · ${(statSync(m).size / 1024).toFixed(1)} kB manifest` : '缺失');
  add('构建', '服务端产物', existsSync(SRV), existsSync(SRV) ? `${mtime(SRV)} · ${(statSync(SRV).size / 1024).toFixed(1)} kB` : '缺失');
}

// ---------- 4. 工具面 ----------
{
  const proxySrc = join(FORK, 'apps', 'mcp-server', 'src', 'stdio-proxy.ts');
  const planSrc = join(FORK, 'apps', 'mcp-server', 'src', 'plan', 'tools.ts');
  const bridgeSrc = join(FORK, 'apps', 'mcp-server', 'src', 'plan', 'bridge-tools.ts');
  const proxy = existsSync(proxySrc) ? readFileSync(proxySrc, 'utf8') : '';
  const plan = existsSync(planSrc) ? readFileSync(planSrc, 'utf8') : '';
  const bridge = existsSync(bridgeSrc) ? readFileSync(bridgeSrc, 'utf8') : '';
  const proxyTools = [...proxy.matchAll(/registerProxyTool\(\s*\n?\s*'([a-z_]+)'/g)].map((m) => m[1]);
  const planTools = [...plan.matchAll(/server\.registerTool\(\s*\n?\s*'([a-z_]+)'/g)].map((m) => m[1]);
  // 桥侧工具走本地 register(...) 包一层，名字仍是第一个字符串参数
  const bridgeTools = [...bridge.matchAll(/\bregister\(\s*\n?\s*'([a-z_]+)'/g)].map((m) => m[1]);
  const all = new Set([...proxyTools, ...planTools, ...bridgeTools]);
  if (all.size > 0) {
    add(
      '接口',
      'MCP 工具数',
      true,
      `${all.size} 个（代理 ${new Set(proxyTools).size} + 计划 ${new Set(planTools).size} + 桥侧 ${new Set(bridgeTools).size}）`,
    );
    const direct = ['bookmark_create', 'bookmark_move', 'bookmark_update', 'bookmark_delete', 'bookmark_batch_move', 'bookmark_batch_delete'];
    const leaked = direct.filter((d) => all.has(d));
    add('接口', '写入只走计划', leaked.length === 0, leaked.length ? `仍有直写工具: ${leaked.join(', ')}` : '6 个直写工具均已撤下');
  } else {
    add('接口', 'MCP 工具数', false, '未能从源码解析出工具定义');
  }
}

// ---------- 4b. 文件模式（D 步：不装扩展也能用） ----------
{
  add('文件模式', '服务端产物', existsSync(SRV_FILE), existsSync(SRV_FILE) ? `${mtime(SRV_FILE)} · ${(statSync(SRV_FILE).size / 1024).toFixed(1)} kB` : 'dist/file-mode.js 缺失（bun run build 没跑）');

  // 工具面从源码解析：读 + 计划 + 桥侧，且读工具里不许混进直写原语
  const fileSrv = join(FORK, 'apps', 'mcp-server', 'src', 'file', 'server.ts');
  const planToolsSrc = join(FORK, 'apps', 'mcp-server', 'src', 'plan', 'tools.ts');
  const bridgeToolsSrc = join(FORK, 'apps', 'mcp-server', 'src', 'plan', 'bridge-tools.ts');
  const fileSrc = existsSync(fileSrv) ? readFileSync(fileSrv, 'utf8') : '';
  const readTools = [...fileSrc.matchAll(/registerReadTool\(\s*\n?\s*'([a-z_]+)'/g)].map((m) => m[1]);
  const planTools = [...(existsSync(planToolsSrc) ? readFileSync(planToolsSrc, 'utf8') : '').matchAll(/server\.registerTool\(\s*\n?\s*'([a-z_]+)'/g)].map((m) => m[1]);
  const bridgeTools = [...(existsSync(bridgeToolsSrc) ? readFileSync(bridgeToolsSrc, 'utf8') : '').matchAll(/\bregister\(\s*\n?\s*'([a-z_]+)'/g)].map((m) => m[1]);
  const direct = ['bookmark_create', 'bookmark_move', 'bookmark_update', 'bookmark_delete'];
  const leaked = [...new Set([...readTools, ...planTools, ...bridgeTools])].filter((t) => direct.includes(t));
  add(
    '文件模式',
    '工具面',
    readTools.length > 0 && planTools.length > 0 && leaked.length === 0,
    readTools.length > 0
      ? `读 ${readTools.length} + 计划 ${planTools.length} + 桥侧 ${bridgeTools.length}${leaked.length ? `，直写泄漏: ${leaked.join(', ')}` : ''}`
      : '未能从 file/server.ts 解析出工具定义',
  );

  const smoke = join(ROOT, '_research', 'file-mode-smoke.mjs');
  if (existsSync(smoke)) {
    const r = sh(process.execPath, [smoke, SRV_FILE], ROOT);
    const hit = /(\d+)\s*\/\s*(\d+)\s*通过/.exec(r.out);
    const ok = r.ok && hit !== null && hit[1] === hit[2];
    add('文件模式', '冒烟（计划→应用→撤销）', ok, hit ? `${hit[1]} / ${hit[2]} 通过` : '冒烟脚本没有输出结论');
  } else {
    add('文件模式', '冒烟（计划→应用→撤销）', false, '_research/file-mode-smoke.mjs 不存在');
  }
}

// ---------- 4c. 命令行通道（bm CLI） ----------
{
  const CLI = join(FORK, 'apps', 'mcp-server', 'dist', 'cli.js');
  const exists = existsSync(CLI);
  add('命令行', '产物', exists, exists ? `${mtime(CLI)} · ${(statSync(CLI).size / 1024).toFixed(1)} kB` : 'dist/cli.js 缺失（bun run build 没跑）');

  const e2e = join(ROOT, '_research', 'cli-e2e.mjs');
  add('命令行', '端到端脚本', existsSync(e2e), existsSync(e2e) ? '_research/cli-e2e.mjs（手动跑：node _research/cli-e2e.mjs …）' : '缺少 _research/cli-e2e.mjs');
  if (exists) {
    const r = sh(process.env.BUN_EXE || 'bun', [CLI, '--help'], ROOT);
    add('命令行', '帮助可运行', r.ok && r.out.includes('bm —— 收藏夹整理'), r.ok ? '打印用法正常' : '执行 --help 失败（BUN_EXE 没设？）');
  }
}

// ---------- 5. 扩展 manifest ----------
let extensionId = null;
{
  const m = join(EXT, 'manifest.json');
  if (existsSync(m)) {
    const j = JSON.parse(readFileSync(m, 'utf8'));
    add('扩展', 'storage 权限', (j.permissions ?? []).includes('storage'), (j.permissions ?? []).join(', '));
    if (j.key) {
      const { createHash } = await import('node:crypto');
      const hash = createHash('sha256').update(Buffer.from(j.key, 'base64')).digest();
      extensionId = [...hash.subarray(0, 16)].map((b) => String.fromCharCode(97 + (b >> 4)) + String.fromCharCode(97 + (b & 15))).join('');
      add('扩展', 'ID 已钉死', true, extensionId);
    } else {
      add('扩展', 'ID 已钉死', false, 'manifest 无 key，换目录 ID 会变');
    }
  }
}

// ---------- 6. 原生消息注册 ----------
if (extensionId) {
  let registered = 0;
  for (const hive of ['Microsoft\\Edge', 'Google\\Chrome']) {
    const r = sh('reg', ['query', `HKCU\\Software\\${hive}\\NativeMessagingHosts\\com.chromium_bookmarks_mcp`]);
    if (r.ok) registered++;
  }
  add('环境', '原生消息注册', registered > 0, `${registered}/2 个浏览器已注册`);
}

// ---------- 7. 连接（扩展是否活着） ----------
const portOpen = await new Promise((resolve) => {
  const s = net.connect({ host: '127.0.0.1', port: 19420, timeout: 1500 });
  s.on('connect', () => { s.destroy(); resolve(true); });
  s.on('error', () => resolve(false));
  s.on('timeout', () => { s.destroy(); resolve(false); });
});
add('环境', '扩展在线（19420）', portOpen, portOpen ? 'host 在监听' : '浏览器没开或扩展没连上');

// ---------- 8. 数据安全 ----------
{
  const dir = join(ROOT, '_backups');
  const files = existsSync(dir)
    ? readdirSync(dir)
        .filter((f) => f.endsWith('.html'))
        .map((f) => ({ f, t: statSync(join(dir, f)).mtimeMs }))
        .sort((a, b) => b.t - a.t)
    : [];
  add('数据', '改动前备份', files.length > 0, files.length ? `${files.length} 份，最新 ${files[0].f}` : '没有备份');
}

// ---------- 输出 ----------
const groups = [...new Set(rows.map((r) => r.group))];
console.log('\n项目自检 —— ' + new Date().toISOString().replace('T', ' ').slice(0, 19) + '\n');
for (const g of groups) {
  console.log(`【${g}】`);
  for (const r of rows.filter((x) => x.group === g)) {
    console.log(`  ${r.ok ? '✓' : '✗'} ${r.name.padEnd(18, ' ')} ${r.detail}`);
  }
  console.log('');
}

const bad = rows.filter((r) => !r.ok);
console.log(bad.length === 0
  ? '结论：全部通过 —— 代码与环境都是好的。'
  : `结论：${bad.length} 项不通过 → ${bad.map((b) => b.name).join('、')}`);

// 机器可读出口，方便别的脚本接
if (process.argv.includes('--json')) {
  console.log('\n' + JSON.stringify({ at: new Date().toISOString(), checks: rows, extensionId }, null, 2));
}

// 生成 STATUS.md —— 进度文档只能由这个脚本产出，不许手写
if (process.argv.includes('--write')) {
  const { writeFileSync } = await import('node:fs');
  const stamp = new Date().toISOString().replace('T', ' ').slice(0, 19);
  const lines = [
    '# STATUS · 项目进度',
    '',
    '> **自动生成，请勿手改。** 刷新命令：`node scripts/status.mjs --write`',
    `> 生成时间：${stamp}`,
    '',
    `## 自检结论：${bad.length === 0 ? '全部通过' : `${bad.length} 项不通过`}`,
    '',
    '| 组 | 项 | 结果 |',
    '|---|---|---|',
    ...rows.map((r) => `| ${r.group} | ${r.ok ? '' : '❌ '}${r.name} | ${r.detail} |`),
    '',
    '---',
    '',
    whatFails(bad),
  ];
  writeFileSync(join(ROOT, 'STATUS.md'), lines.join('\n'), 'utf8');
  console.log('\n已写入 STATUS.md');
}

function whatFails(bad) {
  if (bad.length === 0) {
    return [
      '## 说明',
      '',
      '这一页只放**能测出来的东西**：测试数、类型检查、构建时间、工具面、权限、注册、连接、备份。',
      '它不回答"设计上要做什么"（见 [DESIGN.md](DESIGN.md)），也不替人做决定。',
      '',
      '阶段与待办不在本文件里——它们在 [HANDOFF.md](HANDOFF.md) 与 `docs/*施工记录.md`，',
      '因为那些是"意图"，一旦写进自动生成的文件反而会假装自己被验证过。',
    ].join('\n');
  }
  return [
    '## 需要处理',
    '',
    ...bad.map((b) => `- **${b.name}**：${b.detail}`),
    '',
    '按 [HANDOFF.md](HANDOFF.md) 第七节的「已知坑」排查。',
  ].join('\n');
}
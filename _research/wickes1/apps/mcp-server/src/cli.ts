#!/usr/bin/env bun
/**
 * `bm` CLI —— 给"只能跑命令、不会接 MCP"的客户端用的一条并行通道。
 *
 * 它不自己实现任何业务逻辑：起一个和 agent 完全相同的 MCP 服务子进程，
 * 说 JSON-RPC，调同一个工具面。所以 CLI 和 agent 看到的世界是同一个，
 * 不会出现"CLI 能做的事 agent 做不了"或反过来的割裂。
 *
 *   bm status / ls / search / tree / count / plans
 *   bm plan -f plan.json          # 预览（不改）
 *   bm apply <plan_id> / undo
 *   bm export -o bookmarks.html [--full]
 *   bm audit / tags / snapshot / migrate
 *
 * 两种后端：
 *   默认           浏览器模式（需要扩展在线）
 *   --file <in>    文件模式（吃导出的 HTML，不需要扩展）
 */
if (typeof Bun === 'undefined') {
  process.stderr.write('bm 需要 Bun（https://bun.sh）。请用 bunx 运行。\n');
  process.exit(1);
}

import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

interface Args {
  json: boolean;
  file?: string;
  out?: string;
  state?: string;
  verbose: boolean;
  rest: string[];
}

const USAGE = `bm —— 收藏夹整理的命令行通道

用法：
  bm [全局选项] <命令> [命令参数]

全局选项：
  --file <导出.html>   走文件模式（不需要扩展）；默认走浏览器模式
  --out <工作副本.html> 文件模式的工作副本路径
  --state <目录>       文件模式的状态目录
  --json              输出原始 JSON（脚本友好）
  --verbose           把服务端 stderr 也打出来
  -h, --help

命令：
  status                          连接/模式/计数
  ls [--folder <id>] [--limit n]  列某个文件夹的子项
  tree [--depth n] [--folder <id>] 看树
  search <关键词> [--limit n]     搜标题/URL
  count [--folder <id>]           计数
  plans                           待应用计划与撤销栈
  plan -f <plan.json> [--note s]  建计划并预览（不改书签）
  apply <plan_id>                 应用计划
  undo [undo_id]                  撤销（默认最近一次）
  export [-o 文件] [--full]       导出 HTML
  audit [--limit n]               审计日志
  tags [--url u] [--tag t]        标签
  snapshot create [--note s] | list | restore <id> [--confirm]
  migrate [--catch-all 其他] [--top-levels 学习,开发] [--confirm]  体系迁移
  lock <folder_id> [--unlock] [--note 说明]   冻结/解冻（浏览器模式）
  locks                           列出冻结区
`;

function parseArgs(argv: string[]): Args {
  const args: Args = { json: false, verbose: false, rest: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case '--json':
        args.json = true;
        break;
      case '--verbose':
        args.verbose = true;
        break;
      case '--file':
        args.file = argv[++i];
        break;
      case '--out':
        args.out = argv[++i];
        break;
      case '--state':
        args.state = argv[++i];
        break;
      default:
        args.rest.push(a);
    }
  }
  return args;
}

function flagValue(rest: string[], name: string): string | undefined {
  const i = rest.indexOf(name);
  return i >= 0 ? rest[i + 1] : undefined;
}

function hasFlag(rest: string[], name: string): boolean {
  return rest.includes(name);
}

function stripFlags(rest: string[], withValue: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    if (withValue.includes(rest[i])) {
      i++;
      continue;
    }
    out.push(rest[i]);
  }
  return out;
}

// ---------------- MCP 子进程 ----------------

class Server {
  private child: ReturnType<typeof spawn>;
  private pending = new Map<number, (msg: unknown) => void>();
  private buf = '';
  private nextId = 1;

  constructor(bin: string, serverPath: string, serverArgs: string[], verbose: boolean) {
    this.child = spawn(bin, [serverPath, ...serverArgs], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.child.stdout!.setEncoding('utf8');
    this.child.stdout!.on('data', (chunk: string) => this.onData(chunk));
    this.child.stderr!.setEncoding('utf8');
    this.child.stderr!.on('data', (chunk: string) => {
      if (verbose) process.stderr.write(chunk);
    });
  }

  private onData(chunk: string): void {
    this.buf += chunk;
    let index: number;
    while ((index = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, index).trim();
      this.buf = this.buf.slice(index + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line) as { id?: number };
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          this.pending.get(msg.id)!(msg);
          this.pending.delete(msg.id);
        }
      } catch {
        // 非 JSON 行（服务端日志）忽略
      }
    }
  }

  rpc(method: string, params: unknown, timeoutMs = 120_000): Promise<unknown> {
    const id = this.nextId++;
    this.child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return new Promise((res, rej) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          rej(new Error(`超时：${method}`));
        }
      }, timeoutMs);
      this.pending.set(id, (msg) => {
        clearTimeout(timer);
        res(msg);
      });
    });
  }

  /** JSON-RPC 通知：没有 id，不等回包 */
  notify(method: string, params?: unknown): void {
    this.child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  async call(tool: string, args: Record<string, unknown> = {}): Promise<unknown> {
    const res = (await this.rpc('tools/call', { name: tool, arguments: args })) as {
      result?: { content?: Array<{ type: string; text?: string }>; isError?: boolean };
    };
    const text = (res.result?.content ?? []).filter((c) => c.type === 'text').map((c) => c.text ?? '').join('\n');
    if (res.result?.isError) throw new CliError(text);
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  kill(): void {
    try {
      this.child.kill();
    } catch {
      // 已退出
    }
  }
}

class CliError extends Error {}

// ---------------- 输出 ----------------

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function printTable(items: Array<Record<string, unknown>>): void {
  if (items.length === 0) {
    process.stdout.write('（空）\n');
    return;
  }
  const rows = items.map((item) => ({
    id: String(item.id ?? ''),
    title: String(item.title ?? ''),
    url: String(item.url ?? (item.type === 'folder' ? '<文件夹>' : '')),
    path: String(item.folderPath ?? ''),
  }));
  const w = {
    id: Math.max(2, ...rows.map((r) => r.id.length)),
    title: Math.min(40, Math.max(5, ...rows.map((r) => r.title.length))),
  };
  for (const row of rows) {
    const title = row.title.length > w.title ? `${row.title.slice(0, w.title - 1)}…` : row.title;
    process.stdout.write(`${row.id.padEnd(w.id)}  ${title.padEnd(w.title)}  ${row.path}\n`);
  }
}

// ---------------- 主流程 ----------------

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const rest = args.rest;

  if (rest.length === 0 || rest[0] === '-h' || rest[0] === '--help' || rest[0] === 'help') {
    process.stdout.write(USAGE);
    return;
  }

  const command = rest[0];
  const commandArgs = rest.slice(1);

  const here = dirname(fileURLToPath(import.meta.url));
  const serverPath = args.file ? join(here, 'file-mode.js') : join(here, 'index.js');
  const serverArgs: string[] = [];
  if (args.file) {
    serverArgs.push('--in', resolve(args.file));
    if (args.out) serverArgs.push('--out', resolve(args.out));
    if (args.state) serverArgs.push('--state', resolve(args.state));
    if (!args.out && !args.state) {
      // 让服务端自己算默认路径（与直接跑 file-mode.js 一致）
    }
  }

  const server = new Server(process.execPath, serverPath, serverArgs, args.verbose);
  const finish = (code = 0): never => {
    server.kill();
    process.exit(code);
    throw new Error('unreachable');
  };

  try {
    await server.rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'bm-cli', version: '0' } });
    server.notify('notifications/initialized');

    switch (command) {
      case 'status': {
        const status = (await server.call('ping')) as Record<string, unknown>;
        if (args.json) return printJson(status);
        process.stdout.write(`模式：${status.mode === 'file' ? '文件' : '浏览器'}\n`);
        if (status.input) process.stdout.write(`导入：${status.input}\n`);
        if (status.output) process.stdout.write(`工作副本：${status.output}\n`);
        process.stdout.write(`书签：${status.bookmarks} 条 ／ 文件夹：${status.folders} 个\n`);
        if (status.externallyModified) process.stdout.write('注意：工作副本被外部改过（计划/撤销已重置）\n');
        return finish();
      }

      case 'ls': {
        const data = (await server.call('bookmark_list', {
          folder_id: flagValue(commandArgs, '--folder'),
          limit: Number(flagValue(commandArgs, '--limit') ?? 100),
        })) as { items: Array<Record<string, unknown>>; total: number; hasMore: boolean };
        if (args.json) return printJson(data);
        printTable(data.items);
        if (data.hasMore) process.stdout.write(`…共 ${data.total} 条，用 --limit 查看更多\n`);
        return finish();
      }

      case 'tree': {
        const data = await server.call('bookmark_get_tree', {
          folder_id: flagValue(commandArgs, '--folder'),
          depth: Number(flagValue(commandArgs, '--depth') ?? 1),
        });
        printJson(data);
        return finish();
      }

      case 'search': {
        const query = stripFlags(commandArgs, ['--limit', '--folder']).join(' ').trim();
        if (!query) {
          process.stderr.write('用法：bm search <关键词>\n');
          return finish(1);
        }
        const data = (await server.call('bookmark_search', {
          query,
          folder_id: flagValue(commandArgs, '--folder'),
          limit: Number(flagValue(commandArgs, '--limit') ?? 50),
        })) as { items: Array<Record<string, unknown>>; total: number };
        if (args.json) return printJson(data);
        printTable(data.items);
        process.stdout.write(`共 ${data.total} 条\n`);
        return finish();
      }

      case 'count': {
        const data = await server.call('bookmark_count', { folder_id: flagValue(commandArgs, '--folder') });
        printJson(data);
        return finish();
      }

      case 'plans': {
        const data = await server.call('bookmark_plan_list');
        printJson(data);
        return finish();
      }

      case 'plan': {
        const file = flagValue(commandArgs, '-f') ?? flagValue(commandArgs, '--file');
        if (!file) {
          process.stderr.write('用法：bm plan -f <plan.json>  （文件内容：{"ops":[...], "note":"..."}）\n');
          return finish(1);
        }
        const payload = JSON.parse(readFileSync(resolve(file), 'utf-8')) as Record<string, unknown>;
        const note = flagValue(commandArgs, '--note') ?? payload.note;
        const data = (await server.call('bookmark_plan', {
          ...payload,
          ...(note !== undefined ? { note } : {}),
        })) as { plan_id?: string; summary?: string; diff?: Array<Record<string, unknown>>; noop_ops?: number };
        if (args.json) return printJson(data);
        process.stdout.write(`计划 ${data.plan_id}：${data.summary}（空转 ${data.noop_ops ?? 0} 条）\n`);
        for (const row of data.diff ?? []) {
          process.stdout.write(`  ${String(row.kind).padEnd(13)} ${String(row.title)}  ${row.from ?? ''}${row.to ? ` → ${row.to}` : ''}\n`);
        }
        process.stdout.write(`\n应用：bm apply ${data.plan_id}\n`);
        return finish();
      }

      case 'apply': {
        const planId = commandArgs[0];
        if (!planId) {
          process.stderr.write('用法：bm apply <plan_id>\n');
          return finish(1);
        }
        const data = await server.call('bookmark_plan_apply', { plan_id: planId });
        printJson(data);
        return finish();
      }

      case 'undo': {
        const undoId = stripFlags(commandArgs, []).find((a) => !a.startsWith('-'));
        const data = await server.call('bookmark_plan_undo', undoId ? { undo_id: undoId } : {});
        printJson(data);
        return finish();
      }

      case 'export': {
        const target = flagValue(commandArgs, '-o') ?? flagValue(commandArgs, '--out');
        const full = hasFlag(commandArgs, '--full');
        // 指定了输出文件就等于要正文
        const data = (await server.call('bookmark_export_html', full || target ? { include_html: true } : {})) as {
          html?: string;
          size?: number;
          output?: string;
        };
        if (target && typeof data.html === 'string') {
          writeFileSync(resolve(target), data.html, 'utf-8');
          process.stdout.write(`已导出：${resolve(target)}（${data.size ?? data.html.length} 字节）\n`);
          return finish();
        }
        printJson(data);
        return finish();
      }

      case 'audit': {
        const data = await server.call('bookmark_audit', { limit: Number(flagValue(commandArgs, '--limit') ?? 50) });
        printJson(data);
        return finish();
      }

      case 'tags': {
        const data = await server.call('bookmark_tags_get', {
          url: flagValue(commandArgs, '--url'),
          tag: flagValue(commandArgs, '--tag'),
          limit: Number(flagValue(commandArgs, '--limit') ?? 100),
        });
        printJson(data);
        return finish();
      }

      case 'snapshot': {
        const sub = commandArgs[0];
        const tail = commandArgs.slice(1);
        if (sub === 'create') {
          printJson(await server.call('bookmark_snapshot_create', { note: flagValue(tail, '--note') }));
          return finish();
        }
        if (sub === 'list') {
          printJson(await server.call('bookmark_snapshot_list'));
          return finish();
        }
        if (sub === 'restore') {
          const id = stripFlags(tail, []).find((a) => !a.startsWith('-'));
          if (!id) {
            process.stderr.write('用法：bm snapshot restore <snapshot_id> [--confirm]\n');
            return finish(1);
          }
          printJson(await server.call('bookmark_snapshot_restore', { snapshot_id: id, confirm: hasFlag(tail, '--confirm') }));
          return finish();
        }
        process.stderr.write('用法：bm snapshot create|list|restore\n');
        return finish(1);
      }

      case 'locks': {
        const data = await server.call('bookmark_locks_get');
        printJson(data);
        return finish();
      }

      case 'lock': {
        const folderId = stripFlags(commandArgs, ['--note']).find((a) => !a.startsWith('-'));
        if (!folderId) {
          process.stderr.write('用法：bm lock <folder_id> [--unlock] [--note 说明]\n');
          return finish(1);
        }
        const data = await server.call('bookmark_lock', {
          folder_id: folderId,
          locked: !hasFlag(commandArgs, '--unlock'),
          ...(flagValue(commandArgs, '--note') ? { note: flagValue(commandArgs, '--note') } : {}),
        });
        printJson(data);
        return finish();
      }

      case 'migrate': {
        const topLevelsRaw = flagValue(commandArgs, '--top-levels');
        const data = await server.call('bookmark_taxonomy_migrate', {
          catch_all: flagValue(commandArgs, '--catch-all'),
          ...(topLevelsRaw ? { top_levels: topLevelsRaw.split(',').map((s) => s.trim()).filter(Boolean) } : {}),
          confirm: hasFlag(commandArgs, '--confirm'),
        });
        printJson(data);
        return finish();
      }

      default:
        process.stderr.write(`不认识的命令：${command}\n\n${USAGE}`);
        return finish(1);
    }
  } catch (err) {
    server.kill();
    if (err instanceof CliError) {
      process.stderr.write(`${err.message}\n`);
    } else {
      process.stderr.write(`出错了：${(err as Error).message}\n`);
    }
    process.exit(1);
  }
}

main().catch((err) => {
  process.stderr.write(`Fatal: ${(err as Error).message}\n`);
  process.exit(1);
});
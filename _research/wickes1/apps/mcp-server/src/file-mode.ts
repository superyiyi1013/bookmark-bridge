#!/usr/bin/env bun
if (typeof Bun === 'undefined') {
  process.stderr.write('chromium-bookmarks-mcp 需要 Bun（https://bun.sh）。请用 bunx 运行，不要在 node 下运行。\n');
  process.exit(1);
}

import { existsSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { startFileMode } from './file/server.js';

const USAGE = `文件模式：直接整理浏览器导出的书签 HTML，不需要安装扩展。

用法：
  bun dist/file-mode.js --in <导出的书签.html> [--out <工作副本.html>] [--state <状态目录>]

参数：
  --in, -i     浏览器导出的 HTML（只读，不会被改动）
  --out, -o    工作副本；默认与输入同目录的 <名字>.organized.html
  --state      id 与撤销记录的存放目录；默认 <工作副本>.bmstate
  --help, -h   显示这段说明

说明：
  本进程是一个 MCP stdio 服务。用 agent 客户端按 stdio 方式接入：
    command = bun（绝对路径）
    args    = [<dist/file-mode.js 绝对路径>, --in, <导入.html>, --out, <工作副本.html>]
  整理完成后，把工作副本导回浏览器即可。想撤销就在对话里说"撤销"，走 bookmark_plan_undo。
`;

function parseArgs(argv: string[]): { input?: string; output?: string; state?: string; help: boolean } {
  const out: { input?: string; output?: string; state?: string; help: boolean } = { help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      out.help = true;
    } else if (arg === '--in' || arg === '-i') {
      out.input = argv[++i];
    } else if (arg === '--out' || arg === '-o') {
      out.output = argv[++i];
    } else if (arg === '--state') {
      out.state = argv[++i];
    } else if (!arg.startsWith('-')) {
      out.input ??= arg;
    } else {
      throw new Error(`不认识的参数：${arg}`);
    }
  }
  return out;
}

function defaultOutput(input: string): string {
  const dir = dirname(input);
  const name = basename(input).replace(/\.html?$/i, '');
  return join(dir, `${name}.organized.html`);
}

async function main(): Promise<void> {
  let args: ReturnType<typeof parseArgs>;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${USAGE}\n${(err as Error).message}\n`);
    process.exit(1);
  }

  if (args.help) {
    process.stdout.write(USAGE);
    return;
  }

  if (!args.input) {
    process.stderr.write(`${USAGE}\n缺少 --in：需要浏览器导出的书签 HTML。\n`);
    process.exit(1);
  }

  const input = resolve(args.input);
  if (!existsSync(input)) {
    process.stderr.write(`找不到导入文件：${input}\n`);
    process.exit(1);
  }

  const output = resolve(args.output ?? defaultOutput(input));
  if (output === input) {
    process.stderr.write('工作副本不能和导入文件是同一个文件（导入文件保持只读）。请用 --out 指定另一个路径。\n');
    process.exit(1);
  }

  await startFileMode({
    input,
    output,
    ...(args.state ? { stateDir: resolve(args.state) } : {}),
  });
}

main().catch((err) => {
  process.stderr.write(`Fatal: ${(err as Error).message}\n`);
  process.exit(1);
});
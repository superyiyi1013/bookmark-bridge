/**
 * 文件模式的 MCP 服务 —— 同一套工具名，换一条数据通路。
 *
 * 只注册"读 + 计划"两类工具：
 *   - 读：ping / get_tree / list / search / get / count / find_duplicates / export_html
 *   - 写：只有计划那七个（bookmark_plan / apply / undo / list / delete_folder / merge / dedupe）
 *
 * 原语（create / move / update / delete / delete_folder）**不注册成工具**，
 * 只给计划执行器用 —— 和浏览器模式里扩展侧原语的地位完全一样。
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import pkg from '../../package.json';
import { setStoreDir } from '../plan/store.js';
import { registerPlanTools } from '../plan/tools.js';
import { registerBridgeTools } from '../plan/bridge-tools.js';
import type { ToolCallResponse } from '../types.js';
import { FileBackend } from './backend.js';

const VERSION = (pkg as { version?: string }).version ?? '0.0.0';

export interface FileModeOptions {
  /** 浏览器导出的 HTML（只读） */
  input: string;
  /** 工作副本；所有变更写它 */
  output: string;
  /** 状态目录；默认 <output>.bmstate */
  stateDir?: string;
}

export interface FileModeServer {
  server: McpServer;
  backend: FileBackend;
}

const ok = (data: unknown) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
});

export function createFileModeServer(opts: FileModeOptions): FileModeServer {
  const stateDir = opts.stateDir ?? `${opts.output}.bmstate`;
  // 计划与撤销栈跟着这个 HTML 走，不跟浏览器模式的全局 cache 混在一起
  setStoreDir(stateDir);

  const backend = new FileBackend({ input: opts.input, output: opts.output, stateDir });

  const server = new McpServer(
    { name: 'chromium-bookmarks-mcp', version: VERSION },
    {
      instructions:
        '文件模式：直接整理浏览器导出的书签 HTML，不需要安装扩展、不需要打开浏览器。' +
        `导入文件只读（${opts.input}）；所有变更写在工作副本（${opts.output}），整理完把这个文件导回浏览器即可。` +
        '所有写入仍然走计划：bookmark_plan 建计划 → bookmark_plan_apply 应用 → bookmark_plan_undo 撤销。',
    },
  );

  function registerReadTool(
    name: string,
    title: string,
    description: string,
    inputSchema: z.ZodObject<z.ZodRawShape>,
    handler: (args: Record<string, unknown>) => ToolCallResponse | Promise<ToolCallResponse>,
  ): void {
    server.registerTool(name, { title, description, inputSchema }, async (args) => {
      const res = await handler(args as Record<string, unknown>);
      if (res.status === 'error') {
        const code = res.code ? ` [${res.code}]` : '';
        return { content: [{ type: 'text' as const, text: `Error${code}: ${res.error}` }], isError: true };
      }
      return ok(res.data);
    });
  }

  registerReadTool(
    'ping',
    'Ping (File Mode)',
    '文件模式的状态：当前工作副本、书签/文件夹计数、以及工作副本是否被外部改过。',
    z.object({}),
    () => ({ status: 'success', data: backend.status() }),
  );

  registerReadTool(
    'bookmark_get_tree',
    'Get Bookmark Tree',
    '返回书签树。默认 depth 2（省 token）；depth:0 表示不限层。可用 folder_id 只取某个子树。',
    z.object({
      folder_id: z.string().optional().describe('只取这个文件夹的子树；省略则全树'),
      depth: z.number().optional().describe('最大返回层数，默认 2；0 表示不限'),
    }),
    (args) => backend.call('bookmark_get_tree', args),
  );

  registerReadTool(
    'bookmark_list',
    'List Bookmarks',
    '列出某个文件夹的直接子项（不递归），带 folderPath 与总数。',
    z.object({
      folder_id: z.string().optional().describe('文件夹 id；省略则为根（0）'),
      limit: z.number().optional().describe('最多返回条数，默认 100'),
      offset: z.number().optional().describe('跳过多少条，默认 0'),
    }),
    (args) => backend.call('bookmark_list', args),
  );

  registerReadTool(
    'bookmark_search',
    'Search Bookmarks',
    '按标题 / URL 子串搜索，可用 folder_id 或 folder_path 限定范围。',
    z.object({
      query: z.string().describe('搜索词'),
      folder_id: z.string().optional().describe('只在这个文件夹子树内搜索'),
      folder_path: z.string().optional().describe('按路径限定范围，如 "收藏夹栏 > 开发"'),
      limit: z.number().optional().describe('最多返回条数，默认 50'),
    }),
    (args) => backend.call('bookmark_search', args),
  );

  registerReadTool(
    'bookmark_get',
    'Get Bookmark',
    '按 id 取单个书签或文件夹的详情（含 folderPath）。',
    z.object({ id: z.string().describe('书签或文件夹 id') }),
    (args) => backend.call('bookmark_get', args),
  );

  registerReadTool(
    'bookmark_count',
    'Count Bookmarks',
    '统计书签 / 文件夹数量，可限定某个文件夹。',
    z.object({ folder_id: z.string().optional().describe('只统计这个文件夹；省略则全库') }),
    (args) => backend.call('bookmark_count', args),
  );

  registerReadTool(
    'bookmark_find_duplicates',
    'Find Duplicates',
    '找出 URL 完全相同的书签组。结果有界：默认最多 50 组，超出用 truncated 标记。',
    z.object({
      folder_id: z.string().optional().describe('只在这个范围内找'),
      limit: z.number().optional().describe('最多返回多少组，默认 50'),
    }),
    (args) => backend.call('bookmark_find_duplicates', args),
  );

  registerReadTool(
    'bookmark_export_html',
    'Export HTML',
    '工作副本本身就是导出结果。默认只返回路径、大小与指纹；需要正文时传 include_html:true（可能很大）。',
    z.object({ include_html: z.boolean().optional().describe('true 才把 HTML 正文一起返回') }),
    (args) => backend.call('bookmark_export_html', args),
  );

  // 写入的唯一通道：与浏览器模式完全同一套计划工具
  registerPlanTools(server, backend.call);
  // 桥侧工具（标签 / 快照 / 审计）：文件模式也共用
  registerBridgeTools(server, backend.call);

  return { server, backend };
}

export async function startFileMode(opts: FileModeOptions): Promise<void> {
  const { server, backend } = createFileModeServer(opts);
  const status = backend.status();
  process.stderr.write(
    `[chromium-bookmarks-mcp] 文件模式：${status.bookmarks} 条书签 / ${status.folders} 个文件夹\n` +
      `  导入（只读）：${status.input}\n  工作副本：${status.output}\n  状态目录：${status.stateDir}\n`,
  );
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
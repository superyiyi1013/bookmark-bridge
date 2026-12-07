/**
 * Process C — MCP Stdio Proxy.
 * Spawned by the AI client. Receives MCP tool calls via stdin (JSON-RPC),
 * proxies them to Process A's HTTP server, returns results via stdout.
 *
 * B 步改造：所有书签写入收敛到「计划 → 应用 → 可撤销」。
 * 原先直接改的 6 个写工具（create / update / move / delete / batch_move /
 * batch_delete）已从对外工具面撤下 —— 它们仍存在于扩展内部，仅作为计划执行器的
 * 底层原语使用，agent 无法再直接调用。
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { readFileSync } from 'node:fs';
import { DEFAULT_PORT, AUTH_TOKEN_HEADER, authTokenPath } from './types.js';
import type { ToolCallResponse } from './types.js';
import pkg from '../package.json';
import { ensureRegistered } from './register.js';
import { registerPlanTools } from './plan/tools.js';
import { registerBridgeTools } from './plan/bridge-tools.js';

const HTTP_BASE = `http://127.0.0.1:${DEFAULT_PORT}`;
const VERSION: string = pkg.version;
// Pretty-print tool output only when explicitly requested; compact JSON keeps
// payloads (and token cost) small for the common case (PERF-5).
const DEBUG_JSON = process.env.BOOKMARKS_MCP_DEBUG === '1';

/**
 * Error thrown for an HTTP-layer failure that is NOT a fetch/connection
 * rejection — i.e. the host answered with a non-OK, non-JSON response. Kept
 * distinct from fetch rejections so error classification stays structural
 * (ARCH-3) instead of substring-based.
 */
export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, statusText: string) {
    super(`HTTP ${status}: ${statusText}`);
    this.name = 'HttpError';
    this.status = status;
  }
}

/**
 * Structurally classify a thrown error as "extension/host not reachable"
 * (ARCH-3). A fetch to a down localhost rejects with a TypeError whose `cause`
 * carries the OS error code; an aborted/timed-out fetch rejects with
 * TimeoutError/AbortError. Anything that is one of our own HttpErrors is a real
 * HTTP response and must NOT be treated as a connection failure.
 */
export function isNotConnectedError(err: unknown): boolean {
  if (err instanceof HttpError) return false;
  if (!(err instanceof Error)) return true; // non-Error rejection from fetch -> treat as down
  if (err.name === 'TimeoutError' || err.name === 'AbortError') return true;
  const code = (err as { cause?: { code?: string } }).cause?.code;
  if (code) {
    // Any connection-establishment / socket failure to 127.0.0.1 means the
    // native host is not running. Enumerated for clarity; the default below
    // also covers it, since every fetch-layer rejection to a dead localhost is
    // NOT_CONNECTED.
    return true;
  }
  // A bare fetch rejection ("fetch failed" TypeError) without a cause code is
  // still a transport failure to the local host.
  return err.name === 'TypeError';
}

const STATUS_CODE_MAP: Record<number, string> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHORIZED',
  503: 'BACKPRESSURE',
};

/**
 * Unwrap the JSON body of ANY non-OK response so host-side errors (400 bad
 * request, 401 unauthorized, 500 tool error, 503 backpressure) reach the caller
 * as a clean tool error carrying a `code` (CORR-6). If the response is not
 * application/json, throw an HttpError so the caller emits a generic message.
 */
export async function unwrapNonOkBody(res: Response): Promise<ToolCallResponse> {
  const contentType = res.headers.get('content-type') ?? '';
  if (contentType.includes('application/json')) {
    const body = await res.json() as ToolCallResponse;
    return {
      ...body,
      // A non-OK response is always surfaced as an error to the caller.
      status: 'error',
      // Preserve a host-supplied code, else derive one from the status.
      code: body.code ?? STATUS_CODE_MAP[res.status] ?? 'TOOL_ERROR',
    };
  }
  throw new HttpError(res.status, res.statusText);
}

/** Read the per-session auth token written by the native host (SEC-1). */
function readAuthToken(): string | null {
  try {
    return readFileSync(authTokenPath(), 'utf-8').trim() || null;
  } catch {
    // Token file may not exist yet (host not started) — proceed unauthenticated
    // and let the host's 401 drive the retry.
    return null;
  }
}

async function fetchCallTool(toolName: string, args: Record<string, unknown>, token: string | null): Promise<Response> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers[AUTH_TOKEN_HEADER] = token;
  return fetch(`${HTTP_BASE}/call-tool`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ toolName, args }),
    signal: AbortSignal.timeout(35_000),
  });
}

export async function callNativeHost(toolName: string, args: Record<string, unknown>): Promise<ToolCallResponse> {
  let res = await fetchCallTool(toolName, args, readAuthToken());

  // On 401, the token file may have been (re)written after we read it — re-read
  // once and retry (SEC-1). If still 401, fall through to unwrap as an error.
  if (res.status === 401) {
    res = await fetchCallTool(toolName, args, readAuthToken());
  }

  if (!res.ok) {
    return unwrapNonOkBody(res);
  }

  return res.json() as Promise<ToolCallResponse>;
}

export async function startStdioProxy(): Promise<void> {
  try {
    ensureRegistered();
  } catch (err) {
    process.stderr.write(`[chromium-bookmarks-mcp] auto-register failed: ${(err as Error).message}\n`);
  }

  const server = new McpServer(
    { name: 'chromium-bookmarks-mcp', version: VERSION },
    { instructions: 'Manage Chromium browser bookmarks. All mutations go through a validated plan that can be undone. Requires the 收藏夹整理 extension to be installed and the browser to be open.' }
  );

  const NOT_CONNECTED_MSG = 'Extension not connected. Please open your browser and ensure the 收藏夹整理 extension is installed.';

  function registerProxyTool(
    name: string,
    title: string,
    description: string,
    inputSchema: z.ZodObject<z.ZodRawShape>,
  ) {
    server.registerTool(name, { title, description, inputSchema }, async (args) => {
      try {
        const result = await callNativeHost(name, args as Record<string, unknown>);
        if (result.status === 'error') {
          const code = result.code ? ` [${result.code}]` : '';
          return { content: [{ type: 'text' as const, text: `Error${code}: ${result.error}` }], isError: true };
        }
        return { content: [{ type: 'text' as const, text: JSON.stringify(result.data, null, DEBUG_JSON ? 2 : undefined) }] };
      } catch (err) {
        if (isNotConnectedError(err)) {
          return { content: [{ type: 'text' as const, text: `${NOT_CONNECTED_MSG} [NOT_CONNECTED]` }], isError: true };
        }
        return { content: [{ type: 'text' as const, text: `Error: ${(err as Error).message}` }], isError: true };
      }
    });
  }

  // Ping
  registerProxyTool('ping', 'Ping', 'Check if the browser extension is connected and responsive.', z.object({}));

  // ---------- 只读工具 ----------
  registerProxyTool(
    'bookmark_get_tree',
    'Get Bookmark Tree',
    'Returns the bookmark tree structure. Default depth is 2 to stay within MCP token limits. Use higher depth for more detail, or depth: 0 for unlimited. Use folder_id to get a subtree.',
    z.object({
      folder_id: z.string().optional().describe('Folder ID to get subtree of. Omit for full tree.'),
      depth: z.number().optional().describe('Max depth to return (default: 2). Folders beyond this show childCount instead of children. Use 0 for unlimited.'),
    }),
  );

  registerProxyTool(
    'bookmark_list',
    'List Bookmarks',
    'List bookmarks in a specific folder (non-recursive). Returns items with folder paths.',
    z.object({
      folder_id: z.string().optional().describe('Folder ID to list. Default: root (0).'),
      limit: z.number().optional().describe('Max items to return. Default: 100.'),
      offset: z.number().optional().describe('Number of items to skip. Default: 0.'),
    }),
  );

  registerProxyTool(
    'bookmark_search',
    'Search Bookmarks',
    'Full-text search across bookmark titles and URLs. Scope to a folder by ID or path.',
    z.object({
      query: z.string().describe('Search query to match against titles and URLs.'),
      folder_id: z.string().optional().describe('Scope search to a specific folder subtree by ID.'),
      folder_path: z.string().optional().describe('Scope search by folder path, e.g. "Bookmarks Bar > Tech > AI". Alternative to folder_id.'),
      limit: z.number().optional().describe('Max results to return. Default: 50.'),
    }),
  );

  registerProxyTool(
    'bookmark_get',
    'Get Bookmark',
    'Get a single bookmark or folder by ID with full details including folder path.',
    z.object({
      id: z.string().describe('Bookmark or folder ID.'),
    }),
  );

  registerProxyTool(
    'bookmark_count',
    'Count Bookmarks',
    'Count total bookmarks and folders, optionally scoped to a specific folder.',
    z.object({
      folder_id: z.string().optional().describe('Folder ID to count within. Omit for global count.'),
    }),
  );

  registerProxyTool(
    'bookmark_find_duplicates',
    'Find Duplicate Bookmarks',
    'Find bookmarks with duplicate URLs. Returns groups of duplicates with their locations.',
    z.object({
      folder_id: z.string().optional().describe('Scope duplicate search to a specific folder.'),
    }),
  );

  // ---------- 计划工具（唯一写入通道） ----------
  registerPlanTools(server, callNativeHost);

  // ---------- 桥侧工具（标签 / 快照 / 审计） ----------
  registerBridgeTools(server, callNativeHost);

  // ---------- 体系与规则引擎 ----------
  registerProxyTool(
    'bookmark_taxonomy_get',
    'Get Taxonomy',
    '读取当前分类体系（顶层分类 + 说明）。agent 用它决定每条书签该落在哪。',
    z.object({}),
  );

  registerProxyTool(
    'bookmark_taxonomy_set',
    'Set Taxonomy',
    '写入新的分类体系。顶层分类建议 ≤10 个，超过 12 个会被拒绝。版本号自增。',
    z.object({
      taxonomy: z.object({}).passthrough().describe('{ id, name, axis, nodes:[{path,desc}], topLevels:[...] }'),
    }),
  );

  registerProxyTool(
    'bookmark_rules_get',
    'Get Classification Rules',
    '读取当前规则、设置、体系版本，以及最近自动归位的记录。',
    z.object({}),
  );

  registerProxyTool(
    'bookmark_rules_set',
    'Set Classification Rules',
    '写入声明式分类规则。规则在浏览器本地执行：新收藏进来自动归位，零 AI 调用。' +
      '规则按顺序匹配，第一条命中生效；when 的条件之间是 AND，数组内部是 OR。空 when 会被拒绝。',
    z.object({
      rules: z
        .array(
          z.object({
            id: z.string().optional(),
            when: z.object({
              domain: z.array(z.string()).optional().describe('域名后缀，如 ["github.com"]'),
              urlContains: z.array(z.string()).optional().describe('URL 子串'),
              titleMatches: z.string().optional().describe('标题正则，忽略大小写'),
              parentPathIn: z.array(z.string()).optional().describe('只在这些父级路径下生效'),
            }),
            then: z.object({ path: z.string().describe('目标路径，如 "开发/代码托管"，不存在会自动创建') }),
          }),
        )
        .describe('规则列表'),
      settings: z
        .object({
          autoFileEnabled: z.boolean().optional(),
          inboxEnabled: z.boolean().optional(),
        })
        .optional(),
    }),
  );

  registerProxyTool(
    'bookmark_rules_test',
    'Test Rules Against Samples',
    '用样本验证规则命中情况，不修改任何书签。给出 title/url/parentPath，返回命中的规则与目标路径。',
    z.object({
      samples: z.array(
        z.object({
          title: z.string().optional(),
          url: z.string().optional(),
          parentPath: z.string().optional(),
        }),
      ),
    }),
  );

  registerProxyTool(
    'bookmark_rules_sweep',
    'Sweep Rules Over Existing Bookmarks',
    '对已有书签跑一遍规则，**只返回建议、不改任何东西**。把 proposals 转成 bookmark_plan 再应用，即可保留撤销能力。',
    z.object({
      folder_id: z.string().optional().describe('只扫这个文件夹；省略则扫全部'),
      limit: z.number().optional().describe('最多返回多少条建议，默认 500'),
    }),
  );

  registerProxyTool(
    'bookmark_inbox',
    'Unclassified Inbox',
    '查看未命中任何规则的新收藏（等待 agent 归类的队列）。传 clear:true 清空；传 remove_ids 只把处理过的那几条移出队列。',
    z.object({
      limit: z.number().optional().describe('最多返回多少条，默认 50'),
      clear: z.boolean().optional().describe('清空队列'),
      remove_ids: z
        .array(z.string())
        .optional()
        .describe('只把这些 id 移出队列（消费完一条划掉一条，不影响其他条目）'),
    }),
  );

  // 三个破坏性工具（删夹 / 合并 / 去重）已迁到计划通道，由 plan/tools.ts 注册，
  // 因此不再在这里代理。它们底层的扩展原语（bookmark_delete_folder 等）仍存在，
  // 但只作为计划执行器的内部原语使用，agent 无法绕过计划直接调用。
  // ---------- 冻结区 ----------
  registerProxyTool(
    'bookmark_locks_get',
    'List Frozen Folders',
    '列出冻结区（locked）：被冻结的文件夹及其子树，agent 不会改动。计划校验会用它拦截越界操作。',
    z.object({}),
  );

  registerProxyTool(
    'bookmark_lock',
    'Freeze / Unfreeze Folder',
    '冻结或解冻一个文件夹（含其整棵子树）。冻结后所有计划只要碰到这棵子树都会被整批拒绝；撤销不受影响。' +
      '这是标记操作，不改书签；传 locked:false 解冻。',
    z.object({
      folder_id: z.string().describe('要冻结/解冻的文件夹 id'),
      locked: z.boolean().optional().describe('true 冻结（默认），false 解冻'),
      note: z.string().optional().describe('为什么冻结，便于日后看懂'),
    }),
  );

  // ---------- 体系迁移（只读建议） ----------
  registerProxyTool(
    'bookmark_migration_proposals',
    'Migration Proposals',
    '给"体系迁移"用的归类建议（只读）：列出规则能判定的书签与判不了的清单。' +
      '通常不需要直接调用，bookmark_taxonomy_migrate 会用它生成计划。',
    z.object({ limit: z.number().optional().describe('最多返回多少条，默认 1000，上限 2000') }),
  );

  // ---------- 导入导出 ----------
  registerProxyTool(
    'bookmark_export_html',
    'Export Bookmarks as HTML',
    'Export bookmarks in Netscape Bookmark HTML format (same as browser export). Returns the HTML string.',
    z.object({
      folder_id: z.string().optional().describe('Export a specific folder subtree. Omit for all bookmarks.'),
    }),
  );

  registerProxyTool(
    'bookmark_import_html',
    'Import Bookmarks from HTML',
    'Import bookmarks from Netscape Bookmark HTML format into the browser. This BYPASSES the plan/undo system and cannot be undone: back up first with bookmark_export_html.',
    z.object({
      html: z.string().describe('Netscape Bookmark HTML content to import.'),
      parent_id: z.string().optional().describe('Parent folder ID to import into. Default: Bookmarks Bar (1).'),
    }),
  );

  // ---------- 分析 ----------
  registerProxyTool(
    'bookmark_check_dead_links',
    'Check Dead Links',
    'Check bookmarks for broken/dead URLs by making HTTP requests. Checks in batches of 5.',
    z.object({
      folder_id: z.string().optional().describe('Scope check to a specific folder.'),
      limit: z.number().optional().describe('Max bookmarks to check. Default: 50.'),
      timeout_ms: z.number().optional().describe('HTTP request timeout in ms. Default: 5000.'),
    }),
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write('MCP stdio proxy started.\n');
}

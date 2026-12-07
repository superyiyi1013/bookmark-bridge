/**
 * 桥侧工具 —— 标签 / 快照 / 审计。
 *
 * 这些能力**不属于浏览器**，所以不走原生消息，直接在本机存储上读写。
 * 唯一的例外是标签写入：它通过计划里的 tag op 落地（规矩 1），这里只提供读。
 *
 * 浏览器模式与文件模式都注册这一组：两种模式共用同一套桥侧状态。
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { buildIndex } from './tree.js';
import { fetchTree, type CallTool } from './exec.js';
import { appendAudit, listAudit } from './audit-store.js';
import { allTags, readTagIndex, sanitizeTag } from './tag-store.js';
import { createSnapshot, listSnapshots } from './snapshot-store.js';
import { normalizeUrl } from './url.js';
import type { ToolCallResponse } from '../types.js';

const ok = (data: unknown) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
});
const fail = (text: string) => ({
  content: [{ type: 'text' as const, text }],
  isError: true as const,
});

type Handler = (args: Record<string, unknown>) => Promise<ToolCallResponse>;

export function registerBridgeTools(server: McpServer, call: CallTool): void {
  function register(
    name: string,
    title: string,
    description: string,
    inputSchema: z.ZodObject<z.ZodRawShape>,
    handler: Handler,
  ): void {
    server.registerTool(name, { title, description, inputSchema }, async (args) => {
      const res = await handler(args as Record<string, unknown>);
      if (res.status === 'error') {
        const code = res.code ? ` [${res.code}]` : '';
        return fail(`Error${code}: ${res.error}`);
      }
      return ok(res.data);
    });
  }

  // ---------- 标签（只读；写入走 plan 的 tag op） ----------
  register(
    'bookmark_tags_get',
    'Get Tags',
    '读取桥侧标签（以归一化 URL 为主键）。可按 id / url / 单个标签筛选；不筛就返回全部（有界）。' +
      '写入标签请用 bookmark_plan 的 tag op：{op:"tag", ids:[...], add:["..."], remove:["..."]}。',
    z.object({
      id: z.string().optional().describe('书签 id；会先查出它的 URL 再取标签'),
      url: z.string().optional().describe('直接按 URL 取（内部会归一化）'),
      tag: z.string().optional().describe('只列含这个标签的 URL'),
      limit: z.number().optional().describe('最多返回多少条，默认 100'),
    }),
    async (a) => {
      const limit = Math.min(Math.max(1, typeof a.limit === 'number' ? a.limit : 100), 500);
      let targetUrl = typeof a.url === 'string' ? a.url : undefined;
      if (!targetUrl && typeof a.id === 'string') {
        const res = await call('bookmark_get', { id: a.id });
        if (res.status === 'error') return { status: 'error', error: res.error, ...(res.code ? { code: res.code } : {}) };
        targetUrl = (res.data as { url?: string }).url;
        if (!targetUrl) return { status: 'error', error: `"${a.id}" 是文件夹，标签只挂在书签上` };
      }

      const index = readTagIndex();
      let items = Object.entries(index.byUrl).map(([url, tags]) => ({ url, tags }));
      if (targetUrl) {
        const key = normalizeUrl(targetUrl);
        items = items.filter((i) => i.url === key);
      }
      if (typeof a.tag === 'string') {
        const wanted = sanitizeTag(a.tag);
        items = items.filter((i) => i.tags.includes(wanted));
      }
      items.sort((x, y) => x.url.localeCompare(y.url));

      return {
        status: 'success',
        data: {
          items: items.slice(0, limit),
          total: items.length,
          truncated: items.length > limit,
          ...(targetUrl ? {} : { overview: allTags(20) }),
        },
      };
    },
  );

  // ---------- 快照（创建 / 列表；恢复走计划工具） ----------
  register(
    'bookmark_snapshot_create',
    'Create Snapshot',
    '给当前书签树拍一个快照（存在本机桥侧目录，最多保留 10 份）。快照用于灾备，不是撤销；' +
      '恢复请用 bookmark_snapshot_restore（走计划、可撤销）。',
    z.object({ note: z.string().optional().describe('给这份快照一句说明') }),
    async (a) => {
      const tree = await fetchTree(call);
      const index = buildIndex(tree as Parameters<typeof buildIndex>[0]);
      const snapshot = createSnapshot(index, typeof a.note === 'string' ? a.note : undefined);
      const bookmarks = snapshot.nodes.filter((n) => n.url !== undefined).length;
      appendAudit({
        action: 'snapshot_create',
        summary: `快照：${bookmarks} 条书签 / ${snapshot.nodes.length - bookmarks} 个文件夹`,
        items: snapshot.nodes.length,
      });
      return {
        status: 'success',
        data: {
          snapshot_id: snapshot.id,
          createdAt: snapshot.createdAt,
          bookmarks,
          folders: snapshot.nodes.length - bookmarks,
          note: snapshot.note ?? null,
        },
      };
    },
  );

  register(
    'bookmark_snapshot_list',
    'List Snapshots',
    '列出本机保存的快照（最新的在前，最多 10 份）。',
    z.object({}),
    async () => ({ status: 'success', data: { snapshots: listSnapshots() } }),
  );

  // ---------- 审计 ----------
  register(
    'bookmark_audit',
    'Read Audit Log',
    '谁在何时改了什么：应用 / 撤销 / 迁移 / 快照 / 冻结。只记 host 与摘要，不落完整 URL（隐私）。',
    z.object({ limit: z.number().optional().describe('最多返回多少条，默认 50') }),
    async (a) => {
      const limit = Math.min(Math.max(1, typeof a.limit === 'number' ? a.limit : 50), 500);
      const entries = listAudit(limit);
      return { status: 'success', data: { entries, total: entries.length } };
    },
  );
}
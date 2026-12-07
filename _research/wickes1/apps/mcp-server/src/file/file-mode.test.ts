/**
 * 文件模式端到端：真的起一个 MCP server，用 MCP client 走一遍
 * 读 → 计划 → 应用 → 撤销，全部落在真实临时文件上。
 *
 * 这条测试就是 D 步的验收证据：
 *  - 不装扩展、不连浏览器，也能把一份导出的 HTML 整理成新 HTML；
 *  - 写入仍然只有一个入口（计划），直写工具不存在；
 *  - 撤销后结构与整理前完全一致。
 */
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { parseNetscapeHtml, type RawNode } from './html.js';
import { createFileModeServer } from './server.js';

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
        </DL><p>
    </DL><p>
    <DT><H3 ADD_DATE="1700000500">其他收藏夹</H3>
    <DL><p>
        <DT><A HREF="https://example.com/x" ADD_DATE="1700000600">示例</A>
    </DL><p>
</DL><p>
`;

/** 只比较"用户看得见的结构"：标题 / URL / 层级顺序，不含 id 与时间 */
function shape(nodes: RawNode[]): unknown {
  return nodes.map((node) => ({
    title: node.title,
    url: node.url ?? null,
    children: node.children ? shape(node.children) : null,
  }));
}

async function textOf(promise: Promise<unknown>): Promise<string> {
  const res = (await promise) as { content?: Array<{ type: string; text?: string }> };
  return (res.content ?? []).map((c) => c.text ?? '').join('');
}

function setupServer() {
  const dir = mkdtempSync(join(tmpdir(), 'bm-mode-'));
  const input = join(dir, 'in.html');
  const output = join(dir, 'out.html');
  const stateDir = join(dir, 'state');
  writeFileSync(input, FIXTURE, 'utf-8');
  return { dir, input, output, stateDir };
}

describe('文件模式 MCP 端到端', () => {
  test('读 → 计划 → 应用 → 撤销：HTML 真的被整理又还原', async () => {
    const { dir, input, output, stateDir } = setupServer();
    const { server } = createFileModeServer({ input, output, stateDir });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'file-mode-test', version: '1.0.0' });

    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

      // ---- 工具面：读 + 计划，直写工具一个都不许有 ----
      const tools = (await client.listTools()).tools.map((t) => t.name);
      for (const name of [
        'ping',
        'bookmark_get_tree',
        'bookmark_list',
        'bookmark_search',
        'bookmark_get',
        'bookmark_count',
        'bookmark_find_duplicates',
        'bookmark_export_html',
        'bookmark_plan',
        'bookmark_plan_apply',
        'bookmark_plan_undo',
        'bookmark_plan_list',
        'bookmark_delete_folder',
        'bookmark_merge_folders',
        'bookmark_deduplicate',
      ]) {
        expect(tools).toContain(name);
      }
      for (const forbidden of ['bookmark_create', 'bookmark_move', 'bookmark_update', 'bookmark_delete']) {
        expect(tools).not.toContain(forbidden);
      }

      // ---- 状态：真的是文件模式，计数对得上 ----
      const status = JSON.parse(await textOf(client.callTool({ name: 'ping', arguments: {} })));
      expect(status.mode).toBe('file');
      expect(status.bookmarks).toBe(3);
      expect(status.folders).toBe(3);

      // ---- 找 id：收藏夹栏 / 开发 / 仓库 A ----
      const tree = JSON.parse(await textOf(client.callTool({ name: 'bookmark_get_tree', arguments: { depth: 0 } }))) as Array<{
        children: Array<{ id: string; title: string; children?: Array<{ id: string; title: string; children?: unknown[] }> }>;
      }>;
      const bar = tree[0]?.children.find((c) => c.title === '收藏夹栏');
      const dev = bar?.children?.find((c) => c.title === '开发') as { id: string; children: Array<{ id: string; title: string }> };
      const repoA = dev.children.find((c) => c.title === '仓库 A');
      expect(bar).toBeDefined();
      expect(repoA).toBeDefined();

      const originalShape = shape(parseNetscapeHtml(FIXTURE));

      // ---- 建计划：在收藏夹栏下建 AI，把 仓库 A 移进去 ----
      const planText = await textOf(
        client.callTool({
          name: 'bookmark_plan',
          arguments: {
            note: '把仓库 A 归到 AI',
            // 这个示例夹只有 1 条：放行"碎夹"守卫（默认会拒绝）
            allow_small_folders: true,
            ops: [
              { op: 'mkdir', temp: 'ai', parent: { id: bar!.id }, title: 'AI' },
              { op: 'move', ids: [repoA!.id], parent: { temp: 'ai' } },
            ],
          },
        }),
      );
      const plan = JSON.parse(planText) as { plan_id: string; summary: string };
      expect(plan.plan_id).toBeTruthy();

      // 建计划不改文件
      expect(shape(parseNetscapeHtml(readFileSync(output, 'utf-8')))).toEqual(originalShape);

      // ---- 应用：新 HTML 落盘 ----
      const applyText = await textOf(client.callTool({ name: 'bookmark_plan_apply', arguments: { plan_id: plan.plan_id } }));
      expect(JSON.parse(applyText).applied).toBe(2);

      const after = parseNetscapeHtml(readFileSync(output, 'utf-8'));
      const barAfter = after[0];
      const aiFolder = barAfter?.children?.find((c) => c.title === 'AI');
      expect(aiFolder).toBeDefined();
      expect(aiFolder?.children?.[0]?.url).toBe('https://github.com/a');
      // 开发夹里只剩 仓库 B
      const devAfter = barAfter?.children?.find((c) => c.title === '开发');
      expect(devAfter?.children?.map((c) => c.title)).toEqual(['仓库 B']);

      // ---- 撤销：结构与整理前完全一致 ----
      const undoText = await textOf(client.callTool({ name: 'bookmark_plan_undo', arguments: {} }));
      expect(JSON.parse(undoText).restored_ops).toBeGreaterThan(0);
      expect(shape(parseNetscapeHtml(readFileSync(output, 'utf-8')))).toEqual(originalShape);
    } finally {
      await client.close();
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test('非法计划：整批拒绝，工作副本零变化', async () => {
    const { dir, input, output, stateDir } = setupServer();
    const { server } = createFileModeServer({ input, output, stateDir });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'file-mode-test-2', version: '1.0.0' });

    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

      const before = readFileSync(output, 'utf-8');
      const res = await client.callTool({
        name: 'bookmark_plan',
        arguments: { ops: [{ op: 'move', ids: ['不存在'], parent: { id: '1' } }] },
      });
      expect(res.isError).toBe(true);
      expect(readFileSync(output, 'utf-8')).toBe(before);

      // 不存在的 id 也不会在撤销栈里留下东西
      const plans = JSON.parse(await textOf(client.callTool({ name: 'bookmark_plan_list', arguments: {} })));
      expect(plans.pending_plans).toEqual([]);
      expect(plans.undo_stack).toEqual([]);
    } finally {
      await client.close();
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test('防瞎忙守卫：碎夹与零变更默认被拒', async () => {
    const { dir, input, output, stateDir } = setupServer();
    const { server } = createFileModeServer({ input, output, stateDir });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'file-mode-guards', version: '1.0.0' });

    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

      const tree = JSON.parse(await textOf(client.callTool({ name: 'bookmark_get_tree', arguments: { depth: 0 } }))) as Array<{
        children: Array<{ id: string; title: string; children?: Array<{ id: string; title: string; children?: Array<{ id: string; title: string }> }> }>;
      }>;
      const bar = tree[0]?.children.find((c) => c.title === '收藏夹栏')!;
      const dev = bar.children!.find((c) => c.title === '开发')!;
      const repoA = dev.children!.find((c) => c.title === '仓库 A')!;

      // ① 新夹只有 1 条 → 默认拒绝
      const small = await client.callTool({
        name: 'bookmark_plan',
        arguments: {
          ops: [
            { op: 'mkdir', temp: 'x', parent: { id: bar.id }, title: '碎夹' },
            { op: 'move', ids: [repoA.id], parent: { temp: 'x' } },
          ],
        },
      });
      expect(small.isError).toBe(true);
      expect(await textOf(Promise.resolve(small))).toContain('碎夹');

      // ② 加了放行开关就能建
      const smallOk = await client.callTool({
        name: 'bookmark_plan',
        arguments: {
          allow_small_folders: true,
          ops: [
            { op: 'mkdir', temp: 'x', parent: { id: bar.id }, title: '碎夹' },
            { op: 'move', ids: [repoA.id], parent: { temp: 'x' } },
          ],
        },
      });
      expect(smallOk.isError).not.toBe(true);

      // ③ 零变更：移到它已经在的位置 → 拒绝
      const noop = await client.callTool({
        name: 'bookmark_plan',
        arguments: { ops: [{ op: 'move', ids: [repoA.id], parent: { path: '收藏夹栏/开发' } }] },
      });
      expect(noop.isError).toBe(true);
      expect(await textOf(Promise.resolve(noop))).toContain('已是目标状态');
    } finally {
      await client.close();
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test('标签可撤销、审计有记录、快照能恢复', async () => {
    const { dir, input, output, stateDir } = setupServer();
    const { server } = createFileModeServer({ input, output, stateDir });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'file-mode-p3', version: '1.0.0' });

    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

      const tree = JSON.parse(await textOf(client.callTool({ name: 'bookmark_get_tree', arguments: { depth: 0 } }))) as Array<{
        children: Array<{ id: string; title: string; children?: Array<{ id: string; title: string; children?: Array<{ id: string; title: string }> }> }>;
      }>;
      const bar = tree[0]?.children.find((c) => c.title === '收藏夹栏')!;
      const dev = bar.children!.find((c) => c.title === '开发')!;
      const repoA = dev.children!.find((c) => c.title === '仓库 A')!;

      // ---- 标签：计划里加，撤销后消失 ----
      const tagPlan = JSON.parse(
        await textOf(
          client.callTool({
            name: 'bookmark_plan',
            arguments: { note: '打标签', ops: [{ op: 'tag', ids: [repoA.id], add: ['官方'] }] },
          }),
        ),
      ) as { plan_id: string };
      const tagApplied = JSON.parse(
        await textOf(client.callTool({ name: 'bookmark_plan_apply', arguments: { plan_id: tagPlan.plan_id } })),
      );
      expect(tagApplied.applied).toBe(1);

      const tagsAfter = JSON.parse(
        await textOf(client.callTool({ name: 'bookmark_tags_get', arguments: { id: repoA.id } })),
      ) as { items: Array<{ url: string; tags: string[] }> };
      expect(tagsAfter.items[0]?.tags).toContain('官方');

      await client.callTool({ name: 'bookmark_plan_undo', arguments: {} });
      const tagsUndone = JSON.parse(
        await textOf(client.callTool({ name: 'bookmark_tags_get', arguments: { id: repoA.id } })),
      ) as { items: Array<{ tags: string[] }> };
      expect(tagsUndone.items).toEqual([]);

      // ---- 审计：应用与撤销都留了记录 ----
      const audit = JSON.parse(await textOf(client.callTool({ name: 'bookmark_audit', arguments: { limit: 10 } }))) as {
        entries: Array<{ action: string }>;
      };
      const actions = audit.entries.map((e) => e.action);
      expect(actions).toContain('apply');
      expect(actions).toContain('undo');

      // ---- 快照：拍一张 → 搬走一条 → 恢复成快照 ----
      const snap = JSON.parse(await textOf(client.callTool({ name: 'bookmark_snapshot_create', arguments: { note: 'P3 验收' } }))) as {
        snapshot_id: string;
      };
      expect(snap.snapshot_id).toBeTruthy();

      const movePlan = JSON.parse(
        await textOf(
          client.callTool({
            name: 'bookmark_plan',
            arguments: {
              allow_small_folders: true,
              ops: [
                { op: 'mkdir', temp: 'ai', parent: { id: bar.id }, title: 'AI' },
                { op: 'move', ids: [repoA.id], parent: { temp: 'ai' } },
              ],
            },
          }),
        ),
      ) as { plan_id: string };
      await client.callTool({ name: 'bookmark_plan_apply', arguments: { plan_id: movePlan.plan_id } });

      const shifted = parseNetscapeHtml(readFileSync(output, 'utf-8'));
      expect(JSON.stringify(shape(shifted))).toContain('AI');

      const restored = JSON.parse(
        await textOf(
          client.callTool({ name: 'bookmark_snapshot_restore', arguments: { snapshot_id: snap.snapshot_id, confirm: true } }),
        ),
      );
      expect(restored.applied).toBeGreaterThan(0);

      // 恢复后：仓库 A 回到 开发，AI 夹消失
      const after = parseNetscapeHtml(readFileSync(output, 'utf-8'));
      const barAfter = after[0];
      expect(barAfter?.children?.map((c) => c.title)).toEqual(['开发']);
      const devAfter = barAfter?.children?.[0];
      expect(devAfter?.children?.map((c) => c.title)).toEqual(['仓库 A', '仓库 B']);
    } finally {
      await client.close();
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
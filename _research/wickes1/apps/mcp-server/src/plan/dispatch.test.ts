/**
 * 计划分发器测试 —— 侧边栏「一键整理 / 还原」走的就是这条通道。
 *
 * 要证明的三件事：
 *   ① 分发器把计划工具原样暴露出来（名字与 MCP 工具面一致）
 *   ② 建计划 → 应用 → 撤销 全程可通过它完成，且撤销后结构复原
 *   ③ 未知工具名明确报错，不静默
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolCallResponse } from '../types.js';
import { createPlanDispatcher } from './dispatch.js';

// ---------------- 内存版书签库（充当扩展） ----------------

interface FakeNode {
  id: string;
  title: string;
  url?: string;
  parentId: string | null;
  index: number;
}

class FakeBrowser {
  nodes = new Map<string, FakeNode>();
  private seq = 100;

  constructor() {
    this.nodes.set('0', { id: '0', title: '', parentId: null, index: 0 });
    this.nodes.set('1', { id: '1', title: '收藏夹栏', parentId: '0', index: 0 });
    this.nodes.set('2', { id: '2', title: '其他收藏夹', parentId: '0', index: 1 });
  }

  private children(parentId: string): FakeNode[] {
    return [...this.nodes.values()]
      .filter((n) => n.parentId === parentId)
      .sort((a, b) => a.index - b.index);
  }

  private nextIndex(parentId: string): number {
    return this.children(parentId).length;
  }

  tree(): unknown[] {
    const build = (id: string): Record<string, unknown> => {
      const node = this.nodes.get(id)!;
      const kids = this.children(id);
      return {
        id: node.id,
        title: node.title,
        ...(node.parentId ? { parentId: node.parentId } : {}),
        ...(node.url ? { url: node.url } : {}),
        ...(node.url ? {} : { children: kids.map((k) => build(k.id)) }),
      };
    };
    return this.children('0').map((n) => build(n.id));
  }

  snapshot(): string {
    return JSON.stringify(this.tree());
  }

  call(name: string, args: Record<string, unknown>): ToolCallResponse {
    switch (name) {
      case 'bookmark_get_tree':
        return { status: 'success', data: this.tree() };
      case 'bookmark_locks_get':
        return { status: 'success', data: { locks: [] } };
      case 'bookmark_create': {
        const parentId = String(args.parent_id);
        if (!this.nodes.has(parentId)) return { status: 'error', error: `no parent ${parentId}` };
        const id = String(++this.seq);
        this.nodes.set(id, {
          id,
          title: String(args.title ?? ''),
          ...(typeof args.url === 'string' ? { url: args.url } : {}),
          parentId,
          index: this.nextIndex(parentId),
        });
        return { status: 'success', data: { id } };
      }
      case 'bookmark_move': {
        const node = this.nodes.get(String(args.id));
        if (!node) return { status: 'error', error: `no node ${args.id}` };
        const parentId = String(args.parent_id);
        if (!this.nodes.has(parentId)) return { status: 'error', error: `no parent ${parentId}` };
        node.parentId = parentId;
        node.index = this.nextIndex(parentId);
        return { status: 'success', data: { id: node.id } };
      }
      case 'bookmark_update': {
        const node = this.nodes.get(String(args.id));
        if (!node) return { status: 'error', error: `no node ${args.id}` };
        if (typeof args.title === 'string') node.title = args.title;
        if (typeof args.url === 'string') node.url = args.url;
        return { status: 'success', data: { id: node.id } };
      }
      case 'bookmark_delete':
        return { status: 'success', data: { ok: this.nodes.delete(String(args.id)) } };
      case 'bookmark_delete_folder': {
        const target = String(args.id);
        const doomed = [...this.nodes.values()].filter((n) => n.parentId === target || n.id === target);
        for (const n of doomed) this.nodes.delete(n.id);
        return { status: 'success', data: { ok: true } };
      }
      default:
        return { status: 'error', error: `fake has no tool ${name}` };
    }
  }
}

// ---------------- 测试 ----------------

let storeDir: string;

beforeEach(() => {
  storeDir = mkdtempSync(join(tmpdir(), 'cbm-dispatch-'));
  process.env.CBM_STORE_DIR = storeDir;
});

afterAll(() => {
  delete process.env.CBM_STORE_DIR;
  try {
    rmSync(storeDir, { recursive: true, force: true });
  } catch {
    /* 临时目录清理失败不影响结论 */
  }
});

function makeDispatcher(browser: FakeBrowser) {
  return createPlanDispatcher(async (name, args) => browser.call(name, args));
}

function textOf(res: { content: { text: string }[] }): string {
  return res.content.map((c) => c.text).join('\n');
}

describe('计划分发器', () => {
  test('暴露全部计划工具', () => {
    const d = makeDispatcher(new FakeBrowser());
    expect(d.names).toContain('bookmark_plan');
    expect(d.names).toContain('bookmark_plan_apply');
    expect(d.names).toContain('bookmark_plan_undo');
    expect(d.names).toContain('bookmark_plan_list');
    expect(d.names).toContain('bookmark_deduplicate');
    expect(d.names).toContain('bookmark_taxonomy_migrate');
    expect(d.names).toContain('bookmark_plan_discard');
    expect(d.names.length).toBe(10);
  });

  test('未知工具明确报错', async () => {
    const res = await makeDispatcher(new FakeBrowser()).dispatch('bookmark_nope', {});
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain('Unknown plan tool');
  });

  test('建计划不改动书签', async () => {
    const browser = new FakeBrowser();
    const before = browser.snapshot();
    const res = await makeDispatcher(browser).dispatch('bookmark_plan', {
      ops: [{ op: 'mkdir', temp: 't', parent: { path: '收藏夹栏' }, title: '一口气' }],
      allow_small_folders: true,
    });
    expect(res.isError).toBeFalsy();
    expect(textOf(res)).toContain('plan_id');
    expect(browser.snapshot()).toBe(before);
  });

  test('丢弃预览计划：只删计划文件，不动书签', async () => {
    const browser = new FakeBrowser();
    const before = browser.snapshot();
    const d = makeDispatcher(browser);

    const planRes = await d.dispatch('bookmark_plan', {
      ops: [{ op: 'mkdir', temp: 't', parent: { path: '收藏夹栏' }, title: '待丢' }],
      allow_small_folders: true,
    });
    const planId = /"plan_id": "([^"]+)"/.exec(textOf(planRes))?.[1]!;
    expect(planId).toBeTruthy();

    const discardRes = await d.dispatch('bookmark_plan_discard', { plan_id: planId });
    expect(discardRes.isError).toBeFalsy();
    expect(textOf(discardRes)).toContain(planId);
    expect(browser.snapshot()).toBe(before);

    // 再应用就该找不到
    const applyRes = await d.dispatch('bookmark_plan_apply', { plan_id: planId });
    expect(applyRes.isError).toBe(true);
    expect(textOf(applyRes)).toContain('找不到计划');
  });

  test('★ 一键整理全链路：建计划 → 应用 → 撤销复原', async () => {
    const browser = new FakeBrowser();
    const before = browser.snapshot();
    const d = makeDispatcher(browser);

    const planRes = await d.dispatch('bookmark_plan', {
      ops: [{ op: 'mkdir', temp: 't', parent: { path: '收藏夹栏' }, title: '一键整理' }],
      allow_small_folders: true,
    });
    const planId = /"plan_id": "([^"]+)"/.exec(textOf(planRes))?.[1];
    expect(planId).toBeTruthy();

    const applyRes = await d.dispatch('bookmark_plan_apply', { plan_id: planId });
    expect(applyRes.isError).toBeFalsy();
    expect(browser.snapshot()).not.toBe(before);

    const undoId = /"undo_id": "([^"]+)"/.exec(textOf(applyRes))?.[1];
    expect(undoId).toBeTruthy();

    const undoRes = await d.dispatch('bookmark_plan_undo', { undo_id: undoId });
    expect(undoRes.isError).toBeFalsy();
    expect(browser.snapshot()).toBe(before);
  });
});
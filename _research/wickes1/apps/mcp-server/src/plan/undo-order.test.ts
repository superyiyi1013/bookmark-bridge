/**
 * 撤销顺序修复的回归测试。
 *
 * 真实事故（2026-12-03 侧边栏一键整理）：一个夹里搬走多条后，夹子变短；
 * 反向 move 带着**原来的 index** 逆序回放，浏览器报
 * `Index out of bounds`，撤销半途失败（op[4] 起）。
 *
 * 这里用一个**会校验 index 越界**的假浏览器复现，再验证修复后能完整复原。
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolCallResponse } from '../types.js';
import type { Op } from './schema.js';
import { repairInverseOrder } from './inverse.js';
import { createPlanDispatcher } from './dispatch.js';

interface FakeNode {
  id: string;
  title: string;
  url?: string;
  parentId: string | null;
  index: number;
}

/** 与 Chromium 一致的语义：index > 子节点数时抛 Index out of bounds */
class StrictBrowser {
  nodes = new Map<string, FakeNode>();
  private seq = 500;

  constructor(seed: Array<[string, string]> = []) {
    this.nodes.set('0', { id: '0', title: '', parentId: null, index: 0 });
    this.nodes.set('1', { id: '1', title: '收藏夹栏', parentId: '0', index: 0 });
    this.nodes.set('2', { id: '2', title: '其他收藏夹', parentId: '0', index: 1 });
    // 一个 5 条的夹
    this.nodes.set('10', { id: '10', title: '五个', parentId: '1', index: 0 });
    seed.forEach(([id, title], i) => {
      this.nodes.set(id, { id, title, url: `https://example.com/${id}`, parentId: '10', index: i });
    });
  }

  children(parentId: string): FakeNode[] {
    return [...this.nodes.values()]
      .filter((n) => n.parentId === parentId)
      .sort((a, b) => a.index - b.index);
  }

  private normalize(parentId: string): void {
    this.children(parentId).forEach((n, i) => {
      n.index = i;
    });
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
          index: this.children(parentId).length,
        });
        return { status: 'success', data: { id } };
      }
      case 'bookmark_move': {
        const node = this.nodes.get(String(args.id));
        if (!node) return { status: 'error', error: `no node ${args.id}` };
        const parentId = String(args.parent_id);
        if (!this.nodes.has(parentId)) return { status: 'error', error: `no parent ${parentId}` };
        const size = this.children(parentId).length;
        const index = typeof args.index === 'number' ? args.index : size;
        // 这就是那条真实报错
        if (index > size) return { status: 'error', error: 'Index out of bounds.' };
        const from = node.parentId!;
        node.parentId = parentId;
        node.index = index;
        this.normalize(parentId);
        if (from !== parentId) this.normalize(from);
        return { status: 'success', data: { id: node.id } };
      }
      case 'bookmark_update': {
        const node = this.nodes.get(String(args.id));
        if (!node) return { status: 'error', error: `no node ${args.id}` };
        if (typeof args.title === 'string') node.title = args.title;
        return { status: 'success', data: { id: node.id } };
      }
      case 'bookmark_delete':
        return { status: 'success', data: { ok: this.nodes.delete(String(args.id)) } };
      case 'bookmark_delete_folder': {
        const target = String(args.id);
        for (const n of [...this.nodes.values()]) {
          if (n.parentId === target || n.id === target) this.nodes.delete(n.id);
        }
        return { status: 'success', data: { ok: true } };
      }
      default:
        return { status: 'error', error: `fake has no tool ${name}` };
    }
  }
}

function seed(): Array<[string, string]> {
  return [
    ['b0', 'B0'],
    ['b1', 'B1'],
    ['b2', 'B2'],
    ['b3', 'B3'],
    ['b4', 'B4'],
  ];
}

let storeDir: string;

beforeEach(() => {
  storeDir = mkdtempSync(join(tmpdir(), 'cbm-undo-order-'));
  process.env.CBM_STORE_DIR = storeDir;
});

afterAll(() => {
  delete process.env.CBM_STORE_DIR;
  try {
    rmSync(storeDir, { recursive: true, force: true });
  } catch {
    /* 清理失败不影响结论 */
  }
});

function textOf(res: { content: { text: string }[] }): string {
  return res.content.map((c) => c.text).join('\n');
}

describe('repairInverseOrder', () => {
  test('结构类排最前、move 按父级与 index 升序、其余排最后', () => {
    const ops: Op[] = [
      { op: 'delete', ids: ['x'] },
      { op: 'move', ids: ['a'], parent: { id: 'p' }, index: 9 },
      { op: 'mkdir', temp: 't', parent: { id: '1' }, title: '夹' },
      { op: 'move', ids: ['b'], parent: { id: 'p' }, index: 2 },
      { op: 'move', ids: ['c'], parent: { id: 'q' }, index: 1 },
      { op: 'update', id: 'z', title: '旧' },
    ];
    const fixed = repairInverseOrder(ops);
    expect(fixed.map((o) => o.op)).toEqual(['mkdir', 'move', 'move', 'move', 'delete', 'update']);
    const moves = fixed.filter((o): o is Extract<Op, { op: 'move' }> => o.op === 'move');
    expect(moves.map((m) => m.ids[0])).toEqual(['b', 'a', 'c']); // p:2, p:9, q:1
  });
});

describe('★ 撤销顺序：搬空一个夹再撤销（真实事故复现）', () => {
  test('index 越界不再发生，撤销后结构逐条复原', async () => {
    const browser = new StrictBrowser(seed());
    const before = browser.snapshot();
    const d = createPlanDispatcher(async (name, args) => browser.call(name, args));

    // 注意 ids 用**升序**（b2,b3,b4），反向记录后就是降序回放 —— 正是事故现场
    const planRes = await d.dispatch('bookmark_plan', {
      ops: [{ op: 'move', ids: ['b2', 'b3', 'b4'], parent: { id: '1' } }],
    });
    expect(planRes.isError).toBeFalsy();
    const planId = /"plan_id": "([^"]+)"/.exec(textOf(planRes))?.[1];
    expect(planId).toBeTruthy();

    const applyRes = await d.dispatch('bookmark_plan_apply', { plan_id: planId });
    expect(applyRes.isError).toBeFalsy();
    expect(browser.snapshot()).not.toBe(before);
    expect(browser.children('10')).toHaveLength(2);

    const undoRes = await d.dispatch('bookmark_plan_undo', {});
    expect(textOf(undoRes)).not.toContain('Index out of bounds');
    expect(undoRes.isError).toBeFalsy();
    expect(browser.snapshot()).toBe(before);
  });

  test('没有修复时同一场景会失败（守住回归意义）', async () => {
    // 直接按原顺序回放，确认假浏览器确实会拒——否则上面的测试就是空转
    const browser = new StrictBrowser(seed());
    browser.call('bookmark_move', { id: 'b2', parent_id: '1' });
    browser.call('bookmark_move', { id: 'b3', parent_id: '1' });
    browser.call('bookmark_move', { id: 'b4', parent_id: '1' });
    // 夹里只剩 b0/b1（2 条），插 index 4 必须失败
    const res = browser.call('bookmark_move', { id: 'b4', parent_id: '10', index: 4 });
    expect(res.status).toBe('error');
    expect(res.error).toContain('Index out of bounds');
  });
});
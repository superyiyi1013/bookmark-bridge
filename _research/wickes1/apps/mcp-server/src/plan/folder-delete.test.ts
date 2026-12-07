/**
 * 计划里删除文件夹（delete_folder）的校验、执行与撤销。
 *
 * 这一组测试守的是 C 收尾最关键的一条承诺：
 * 「删文件夹也能撤销」——而且撤销不能多东西、不能少东西。
 */
import { describe, expect, test } from 'bun:test';
import type { ToolCallResponse } from '../types.js';
import type { Op, PlanInput } from './schema.js';
import { buildIndex } from './tree.js';
import { validatePlan } from './validate.js';
import { computeInverse } from './inverse.js';
import { executeOps, type CallTool } from './exec.js';

interface N {
  id: string;
  title: string;
  url?: string;
  parentId: string | null;
}

/** 内存版书签库，够跑计划执行器即可 */
class FakeBrowser {
  nodes = new Map<string, N>();
  order = new Map<string, string[]>();
  private seq = 500;

  constructor() {
    this.nodes.set('0', { id: '0', title: '', parentId: null });
    this.nodes.set('1', { id: '1', title: '收藏夹栏', parentId: '0' });
    this.nodes.set('2', { id: '2', title: '其他收藏夹', parentId: '0' });
    this.order.set('0', ['1', '2']);
    this.order.set('1', []);
    this.order.set('2', []);
  }

  insert(id: string, parentId: string, title: string, url?: string, index?: number) {
    const siblings = this.order.get(parentId) ?? [];
    if (index === undefined || index < 0 || index > siblings.length) siblings.push(id);
    else siblings.splice(index, 0, id);
    this.order.set(parentId, siblings);
    this.nodes.set(id, { id, title, url, parentId });
  }

  detach(id: string) {
    const node = this.nodes.get(id);
    if (!node) return;
    const siblings = this.order.get(node.parentId ?? '0') ?? [];
    this.order.set(node.parentId ?? '0', siblings.filter((x) => x !== id));
    this.nodes.delete(id);
    this.order.delete(id);
  }

  /** 递归删除（等价 chrome.bookmarks.removeTree） */
  removeTree(id: string) {
    for (const child of [...(this.order.get(id) ?? [])]) this.removeTree(child);
    this.detach(id);
  }

  tree(): unknown[] {
    const build = (id: string): Record<string, unknown> => {
      const node = this.nodes.get(id)!;
      const kids = this.order.get(id) ?? [];
      return {
        id: node.id,
        title: node.title,
        ...(node.url ? { url: node.url } : {}),
        ...(node.parentId ? { parentId: node.parentId } : {}),
        ...(node.url ? {} : { children: kids.map(build) }),
      };
    };
    return (this.order.get('0') ?? []).map(build).map((n) => ({ ...n, parentId: '0' }));
  }

  /** 只看结构与顺序，不看 id */
  snapshot(): string[] {
    const out: string[] = [];
    const walk = (parentId: string, prefix: string) => {
      (this.order.get(parentId) ?? []).forEach((id, i) => {
        const n = this.nodes.get(id)!;
        const path = `${prefix}/${n.title}[${i}]${n.url ? `=${n.url}` : ''}`;
        out.push(path);
        if (!n.url) walk(id, path.replace(/\[\d+\]/, ''));
      });
    };
    walk('0', '');
    return out;
  }

  call: CallTool = async (name, args): Promise<ToolCallResponse> => {
    switch (name) {
      case 'bookmark_create': {
        const id = `n${this.seq++}`;
        this.insert(
          id,
          String(args.parent_id),
          String(args.title ?? ''),
          args.url === undefined ? undefined : String(args.url),
          args.index === undefined ? undefined : Number(args.index),
        );
        return { status: 'success', data: { id } };
      }
      case 'bookmark_move': {
        const id = String(args.id);
        const node = this.nodes.get(id);
        if (!node) return { status: 'error', error: 'not found' };
        const siblings = this.order.get(node.parentId ?? '0') ?? [];
        this.order.set(node.parentId ?? '0', siblings.filter((x) => x !== id));
        this.insert(id, String(args.parent_id), node.title, node.url, args.index === undefined ? undefined : Number(args.index));
        return { status: 'success', data: { id } };
      }
      case 'bookmark_delete': {
        const id = String(args.id);
        if (!this.nodes.has(id)) return { status: 'error', error: 'not found' };
        this.detach(id);
        return { status: 'success', data: {} };
      }
      case 'bookmark_delete_folder': {
        const id = String(args.id);
        if (!this.nodes.has(id)) return { status: 'error', error: 'not found' };
        this.removeTree(id);
        return { status: 'success', data: {} };
      }
      default:
        return { status: 'error', error: `unexpected tool ${name}` };
    }
  };
}

/** 收藏夹栏 / 工作 / { 书签A, 子夹 / 书签B } */
function makeFixture() {
  const b = new FakeBrowser();
  b.insert('w', '1', '工作');
  b.insert('w1', 'w', '书签A', 'https://a.example/1');
  b.insert('ws', 'w', '子夹');
  b.insert('w2', 'ws', '书签B', 'https://b.example/2');
  return b;
}

const plan = (ops: Op[]): PlanInput => ({ ops });

describe('delete_folder 校验', () => {
  test('书签不能用 delete_folder', () => {
    const b = makeFixture();
    const r = validatePlan(plan([{ op: 'delete_folder', ids: ['w1'] }]), buildIndex(b.tree() as never));
    expect(r.ok).toBe(false);
  });

  test('根文件夹不能删', () => {
    const b = makeFixture();
    const r = validatePlan(plan([{ op: 'delete_folder', ids: ['1'] }]), buildIndex(b.tree() as never));
    expect(r.ok).toBe(false);
  });

  test('不存在的 id 拒绝', () => {
    const b = makeFixture();
    const r = validatePlan(plan([{ op: 'delete_folder', ids: ['nope'] }]), buildIndex(b.tree() as never));
    expect(r.ok).toBe(false);
  });

  test('同一 op 里同时删父子会被拒（执行顺序无歧义）', () => {
    const b = makeFixture();
    const r = validatePlan(plan([{ op: 'delete_folder', ids: ['w', 'ws'] }]), buildIndex(b.tree() as never));
    expect(r.ok).toBe(false);
  });

  test('正常文件夹通过', () => {
    const b = makeFixture();
    const r = validatePlan(plan([{ op: 'delete_folder', ids: ['w'] }]), buildIndex(b.tree() as never));
    expect(r.ok).toBe(true);
  });
});

describe('delete_folder 执行与撤销', () => {
  test('删掉整棵子树后撤销，结构与顺序完全复原', async () => {
    const b = makeFixture();
    const before = b.snapshot();
    const index = buildIndex(b.tree() as never);

    const p = plan([{ op: 'delete_folder', ids: ['w'] }]);
    expect(validatePlan(p, index).ok).toBe(true);

    const fwd = await executeOps(p.ops, index, b.call);
    expect(fwd.ok).toBe(true);
    expect(b.snapshot()).not.toContain('/收藏夹栏/工作[0]');

    const inv = computeInverse(index, p, fwd.created);
    expect(inv.ok).toBe(true);
    if (!inv.ok) return;

    // 重建按前序：工作(夹) → 书签A → 子夹 → 书签B
    expect(inv.inverse.map((o) => o.op)).toEqual(['mkdir', 'create', 'mkdir', 'create']);

    const undo = await executeOps(inv.inverse, index, b.call);
    expect(undo.ok).toBe(true);
    expect(b.snapshot()).toEqual(before);
  });

  test('先把子节点移出去、再删空夹：撤销不会重复重建', async () => {
    const b = makeFixture();
    const before = b.snapshot();
    const index = buildIndex(b.tree() as never);

    const p = plan([
      { op: 'move', ids: ['w1', 'ws'], parent: { id: '1' } },
      { op: 'delete_folder', ids: ['w'] },
    ]);
    expect(validatePlan(p, index).ok).toBe(true);

    const fwd = await executeOps(p.ops, index, b.call);
    expect(fwd.ok).toBe(true);

    const inv = computeInverse(index, p, fwd.created);
    expect(inv.ok).toBe(true);
    if (!inv.ok) return;

    const undo = await executeOps(inv.inverse, index, b.call);
    expect(undo.ok).toBe(true);
    expect(b.snapshot()).toEqual(before);

    // 关键：书签A 只能出现一次，不能被"移走的那份"和"重建的那份"同时留下
    expect(b.snapshot().filter((l) => l.includes('书签A')).length).toBe(1);
  });
});
/**
 * 计划模型的单元测试。
 *
 * 两条硬指标直接对应验收标准：
 *   ① 计划里有一个不存在的 id → 整批拒绝，书签零变化
 *   ② 执行一次后撤销 → 结构完全复原
 */
import { describe, expect, test } from 'bun:test';
import type { ToolCallResponse } from '../types.js';
import type { Op, PlanInput } from './schema.js';
import { buildIndex, resolveParent, type BookmarkIndex } from './tree.js';
import { validatePlan } from './validate.js';
import { computeInverse, summarize } from './inverse.js';
import { executeOps, type CallTool } from './exec.js';
import { planToRows } from './render.js';

// ---------------- 内存版书签库（充当扩展） ----------------

interface FakeNode {
  id: string;
  title: string;
  url?: string;
  parentId: string | null;
}

class FakeBrowser {
  nodes = new Map<string, FakeNode>();
  order = new Map<string, string[]>(); // parentId -> child ids
  private seq = 100;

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

  remove(id: string) {
    const node = this.nodes.get(id);
    if (!node) return false;
    const siblings = this.order.get(node.parentId ?? '0') ?? [];
    this.order.set(node.parentId ?? '0', siblings.filter((x) => x !== id));
    this.nodes.delete(id);
    this.order.delete(id);
    return true;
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

  /** 结构快照：只看父级/标题/URL/顺序，不看 id */
  snapshot(): string[] {
    const lines: string[] = [];
    const walk = (parentId: string, prefix: string) => {
      const kids = this.order.get(parentId) ?? [];
      kids.forEach((childId, i) => {
        const node = this.nodes.get(childId)!;
        const path = `${prefix}/${node.title}[${i}]`;
        lines.push(`${path}|${node.url ?? '(folder)'}`);
        if (!node.url) walk(childId, path);
      });
    };
    walk('1', '收藏夹栏');
    walk('2', '其他收藏夹');
    return lines.sort();
  }

  call: CallTool = async (name, args): Promise<ToolCallResponse> => {
    try {
      switch (name) {
        case 'bookmark_get_tree':
          return { status: 'success', data: this.tree() };
        case 'bookmark_create': {
          const id = `n${this.seq++}`;
          this.insert(id, String(args.parent_id), String(args.title), args.url as string | undefined, args.index as number | undefined);
          return { status: 'success', data: { id, title: args.title, url: args.url } };
        }
        case 'bookmark_move': {
          const id = String(args.id);
          const node = this.nodes.get(id);
          if (!node) return { status: 'error', error: `Bookmark not found: ${id}` };
          this.remove(id);
          this.insert(id, String(args.parent_id), node.title, node.url, args.index as number | undefined);
          return { status: 'success', data: { id } };
        }
        case 'bookmark_update': {
          const node = this.nodes.get(String(args.id));
          if (!node) return { status: 'error', error: `Bookmark not found: ${args.id}` };
          if (args.title !== undefined) node.title = String(args.title);
          if (args.url !== undefined) node.url = String(args.url);
          return { status: 'success', data: { id: node.id } };
        }
        case 'bookmark_delete': {
          const id = String(args.id);
          const node = this.nodes.get(id);
          if (!node) return { status: 'error', error: `Bookmark not found: ${id}` };
          this.remove(id);
          return { status: 'success', data: { deleted: node } };
        }
        default:
          return { status: 'error', error: `unexpected tool ${name}` };
      }
    } catch (err) {
      return { status: 'error', error: (err as Error).message };
    }
  };
}

async function indexOf(browser: FakeBrowser): Promise<BookmarkIndex> {
  const tree = (await browser.call('bookmark_get_tree', {})) as { data: unknown[] };
  return buildIndex(tree.data as never);
}

function seedBrowser(): FakeBrowser {
  const b = new FakeBrowser();
  b.insert('a1', '1', '综合资源');
  b.insert('a2', '1', '开发资源网站');
  b.insert('b1', 'a1', '果核剥壳', 'https://ghxi.com');
  b.insert('b2', 'a1', '搜狗翻译', 'https://fanyi.sogou.com');
  b.insert('b3', 'a1', 'Tampermonkey', 'https://tampermonkey.net');
  b.insert('c1', 'a2', '菜鸟教程', 'https://runoob.com');
  b.insert('c2', 'a2', '洛谷', 'https://luogu.com.cn');
  return b;
}

// ---------------- 索引 ----------------

describe('buildIndex', () => {
  test('路径按中文夹名拼接，根容器不参与', () => {
    const b = seedBrowser();
    const idx = buildIndex(b.tree() as never);
    expect(idx.byId.get('b1')?.path).toBe('收藏夹栏/综合资源');
    expect(idx.byId.get('a1')?.path).toBe('收藏夹栏/综合资源');
    expect(idx.folderByPath.get('收藏夹栏/综合资源')).toBe('a1');
  });

  test('digest 对同一结构稳定，结构一变就变', () => {
    const b = seedBrowser();
    const d1 = buildIndex(b.tree() as never).digest;
    const d2 = buildIndex(b.tree() as never).digest;
    expect(d1).toBe(d2);
    b.insert('zz', '1', '新夹');
    expect(buildIndex(b.tree() as never).digest).not.toBe(d1);
  });
});

describe('resolveParent', () => {
  const idx = buildIndex(seedBrowser().tree() as never);

  test('按 id 解析', () => {
    expect(resolveParent({ id: 'a1' }, idx, new Map())).toEqual({ ok: true, id: 'a1' });
  });

  test('按路径解析，兼容 ">" 分隔', () => {
    expect(resolveParent({ path: '收藏夹栏 > 综合资源' }, idx, new Map())).toEqual({ ok: true, id: 'a1' });
  });

  test('书签不能当父级', () => {
    const r = resolveParent({ id: 'b1' }, idx, new Map());
    expect(r.ok).toBe(false);
  });

  test('路径不存在报错', () => {
    const r = resolveParent({ path: '收藏夹栏/根本没有' }, idx, new Map());
    expect(r.ok).toBe(false);
  });

  test('temp 未创建时报错', () => {
    const r = resolveParent({ temp: 'f9' }, idx, new Map());
    expect(r.ok).toBe(false);
  });
});

// ---------------- 校验（验收标准 ①） ----------------

describe('validatePlan — 不合法一律整批拒绝', () => {
  const idx = buildIndex(seedBrowser().tree() as never);

  const bad = (ops: Op[]) => validatePlan({ ops }, idx);

  test('移动一个不存在的 id 会被拒', () => {
    const r = bad([{ op: 'move', ids: ['不存在'], parent: { id: 'a2' } }]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors[0].message).toContain('不存在');
  });

  test('一条合法 + 一条不合法 → 整批被拒', () => {
    const r = bad([
      { op: 'move', ids: ['b1'], parent: { id: 'a2' } },
      { op: 'move', ids: ['幽灵'], parent: { id: 'a2' } },
    ]);
    expect(r.ok).toBe(false);
  });

  test('根文件夹不可移动 / 不可删除', () => {
    expect(bad([{ op: 'move', ids: ['1'], parent: { id: '2' } }]).ok).toBe(false);
    expect(bad([{ op: 'delete', ids: ['1'] }]).ok).toBe(false);
  });

  test('update 必须至少给一个字段', () => {
    expect(bad([{ op: 'update', id: 'b1' }]).ok).toBe(false);
  });

  test('文件夹没有 url 可改', () => {
    expect(bad([{ op: 'update', id: 'a1', url: 'https://x.com' }]).ok).toBe(false);
  });

  test('计划内不支持删文件夹（撤销无法重建子树）', () => {
    expect(bad([{ op: 'delete', ids: ['a1'] }]).ok).toBe(false);
  });

  test('temp 必须先定义后引用', () => {
    const r = bad([
      { op: 'move', ids: ['b1'], parent: { temp: 'f1' } },
      { op: 'mkdir', temp: 'f1', parent: { id: '1' }, title: '后定义的夹' },
    ]);
    expect(r.ok).toBe(false);
  });

  test('不能把文件夹移进自己的子孙', () => {
    const r = bad([{ op: 'move', ids: ['a1'], parent: { id: 'b1' } }]);
    expect(r.ok).toBe(false);
  });

  test('完全合法的计划通过', () => {
    const r = validatePlan(
      {
        ops: [
          { op: 'mkdir', temp: 'f1', parent: { id: '1' }, title: 'AI 工具' },
          { op: 'move', ids: ['b1', 'b2'], parent: { temp: 'f1' } },
          { op: 'update', id: 'b3', title: '油猴脚本管理器' },
        ],
      },
      idx,
    );
    expect(r.ok).toBe(true);
  });
});

// ---------------- 反向操作 ----------------

describe('computeInverse', () => {
  test('move 反向带原父级与原位置', () => {
    const idx = buildIndex(seedBrowser().tree() as never);
    const plan: PlanInput = { ops: [{ op: 'move', ids: ['b2'], parent: { id: 'a2' } }] };
    const r = computeInverse(idx, plan, new Map());
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.inverse).toEqual([{ op: 'move', ids: ['b2'], parent: { id: 'a1' }, index: 1 }]);
  });

  test('update 反向还原旧标题', () => {
    const idx = buildIndex(seedBrowser().tree() as never);
    const plan: PlanInput = { ops: [{ op: 'update', id: 'b3', title: '改了' }] };
    const r = computeInverse(idx, plan, new Map());
    if (!r.ok) throw new Error('should be ok');
    expect(r.inverse[0]).toEqual({ op: 'update', id: 'b3', title: 'Tampermonkey' });
  });

  test('delete 反向用 create 重建（内容与位置一致）', () => {
    const idx = buildIndex(seedBrowser().tree() as never);
    const plan: PlanInput = { ops: [{ op: 'delete', ids: ['b2'] }] };
    const r = computeInverse(idx, plan, new Map());
    if (!r.ok) throw new Error('should be ok');
    expect(r.inverse[0]).toMatchObject({
      op: 'create',
      parent: { id: 'a1' },
      title: '搜狗翻译',
      url: 'https://fanyi.sogou.com',
    });
  });

  test('反向顺序与操作相反', () => {
    const idx = buildIndex(seedBrowser().tree() as never);
    const plan: PlanInput = {
      ops: [
        { op: 'mkdir', temp: 'f1', parent: { id: '1' }, title: 'X' },
        { op: 'move', ids: ['b1'], parent: { temp: 'f1' } },
      ],
    };
    const created = new Map([['f1', 'new1']]);
    const r = computeInverse(idx, plan, created);
    if (!r.ok) throw new Error('should be ok');
    // 先撤销 move，再撤销 mkdir
    expect(r.inverse[0].op).toBe('move');
    expect(r.inverse[1]).toEqual({ op: 'delete', ids: ['new1'] });
  });

  test('多步操作摘要可读', () => {
    expect(summarize({ ops: [{ op: 'move', ids: ['a', 'b'], parent: { id: '1' } }, { op: 'delete', ids: ['c'] }] })).toBe('move×2, delete×1');
  });
});

// ---------------- 执行 + 撤销（验收标准 ②） ----------------

describe('端到端：校验 → 执行 → 撤销', () => {
  test('非法计划：书签零变化', async () => {
    const b = seedBrowser();
    const before = b.snapshot();
    const idx = await indexOf(b);

    const plan: PlanInput = {
      ops: [
        { op: 'move', ids: ['b1'], parent: { id: 'a2' } },
        { op: 'move', ids: ['不存在的id'], parent: { id: 'a2' } },
      ],
    };

    const v = validatePlan(plan, idx);
    expect(v.ok).toBe(false);
    // 校验失败 → 不执行任何东西
    expect(b.snapshot()).toEqual(before);
  });

  test('合法计划执行后结构真的变了', async () => {
    const b = seedBrowser();
    const before = b.snapshot();
    const idx = await indexOf(b);

    const plan: PlanInput = {
      ops: [
        { op: 'mkdir', temp: 'f1', parent: { id: '1' }, title: 'AI 工具' },
        { op: 'move', ids: ['b1', 'b3'], parent: { temp: 'f1' } },
      ],
    };
    expect(validatePlan(plan, idx).ok).toBe(true);

    const out = await executeOps(plan.ops, idx, b.call);
    expect(out.ok).toBe(true);
    expect(out.created.get('f1')).toBeDefined();
    expect(b.snapshot()).not.toEqual(before);
  });

  test('执行一次后撤销，结构与操作前完全一致', async () => {
    const b = seedBrowser();
    const before = b.snapshot();
    const idx = await indexOf(b);

    const plan: PlanInput = {
      ops: [
        { op: 'mkdir', temp: 'f1', parent: { id: '1' }, title: 'AI 工具' },
        { op: 'move', ids: ['b1', 'b3'], parent: { temp: 'f1' } },
        { op: 'move', ids: ['c1'], parent: { id: 'a1' } },
        { op: 'update', id: 'b2', title: '搜狗翻译（改名）' },
      ],
    };

    expect(validatePlan(plan, idx).ok).toBe(true);
    const fwd = await executeOps(plan.ops, idx, b.call);
    expect(fwd.ok).toBe(true);
    expect(b.snapshot()).not.toEqual(before);

    const inv = computeInverse(idx, plan, fwd.created);
    expect(inv.ok).toBe(true);
    if (!inv.ok) return;

    // 撤销执行时用**执行前**的索引解析（反向 op 引用的是旧树里的 id）
    const undo = await executeOps(inv.inverse, idx, b.call);
    expect(undo.ok).toBe(true);
    expect(b.snapshot()).toEqual(before);
  });

  test('删除后撤销：内容与位置复原（id 允许变化）', async () => {
    const b = seedBrowser();
    const before = b.snapshot();
    const idx = await indexOf(b);

    const plan: PlanInput = { ops: [{ op: 'delete', ids: ['b2', 'c2'] }] };
    const fwd = await executeOps(plan.ops, idx, b.call);
    expect(fwd.ok).toBe(true);
    expect(b.snapshot()).not.toEqual(before);

    const inv = computeInverse(idx, plan, fwd.created);
    if (!inv.ok) throw new Error(inv.error);
    const undo = await executeOps(inv.inverse, idx, b.call);
    expect(undo.ok).toBe(true);
    expect(b.snapshot()).toEqual(before);
  });

  test('中途失败时 performed 只包含已生效的部分', async () => {
    const b = seedBrowser();
    const idx = await indexOf(b);

    // 第二条 move 的目标 id 在库里不存在于执行阶段（绕过校验模拟运行期失败）
    const ops: Op[] = [
      { op: 'move', ids: ['b1'], parent: { id: 'a2' } },
      { op: 'move', ids: ['已消失'], parent: { id: 'a2' } },
    ];
    const out = await executeOps(ops, idx, b.call);
    expect(out.ok).toBe(false);
    expect(out.performed).toEqual([{ op: 'move', ids: ['b1'], parent: { id: 'a2' } }]);
  });
});

// ---------------- 渲染 ----------------

describe('planToRows', () => {
  test('新建夹的路径能带到后续 move 的可读输出里', () => {
    const idx = buildIndex(seedBrowser().tree() as never);
    const plan: PlanInput = {
      ops: [
        { op: 'mkdir', temp: 'f1', parent: { path: '收藏夹栏' }, title: 'AI 工具' },
        { op: 'move', ids: ['b1'], parent: { temp: 'f1' } },
      ],
    };
    const { rows } = planToRows(plan, idx);
    expect(rows[0].to).toBe('收藏夹栏/AI 工具');
    expect(rows[1].to).toBe('收藏夹栏/AI 工具');
    expect(rows[1].from).toBe('收藏夹栏/综合资源');
  });
});
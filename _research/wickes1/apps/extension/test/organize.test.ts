/**
 * 一键整理编排测试。
 *
 * 关键约束：它**只拼计划**，绝不直接写书签——所以这里断言的全部是
 * 「交给宿主的 ops 长什么样」，以及用户看到的那句话是否诚实（跳过/新建都写清楚）。
 */
import { describe, expect, test } from 'bun:test';
import type { ToolCallResponse } from '@chromium-bookmarks-mcp/shared';
import type { PlanToolResult } from '../entrypoints/background/plan-call.js';
import {
  applyOrganize,
  buildAgentPrompt,
  buildFolderIndex,
  buildOrganizeOps,
  jsonOf,
  previewOrganize,
  type RawNode,
} from '../entrypoints/background/organize.js';

const subtree: RawNode = {
  id: '1',
  title: '收藏夹栏',
  children: [
    {
      id: '10',
      title: '开发',
      children: [
        { id: '11', title: '代码托管', children: [] },
        { id: '12', title: '语言参考', children: [] },
      ],
    },
    { id: '20', title: '学习', children: [] },
  ],
};

function ok<T>(data: T): PlanToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data) }] };
}

describe('buildFolderIndex', () => {
  test('拍出完整路径', () => {
    const index = buildFolderIndex(subtree);
    expect(index.get('收藏夹栏')).toBe('1');
    expect(index.get('收藏夹栏/开发')).toBe('10');
    expect(index.get('收藏夹栏/开发/代码托管')).toBe('11');
    expect(index.get('收藏夹栏/学习')).toBe('20');
  });
});

describe('buildOrganizeOps', () => {
  test('目标已存在 → 只 move 到 id', () => {
    const index = buildFolderIndex(subtree);
    const built = buildOrganizeOps([{ id: 'b1', to: '开发/代码托管' }], index);
    expect(built.ops).toEqual([{ op: 'move', ids: ['b1'], parent: { id: '11' } }]);
    expect(built.created).toBe(0);
    expect(built.moved).toBe(1);
  });

  test('目标不存在 → 逐级 mkdir，父级引用成链', () => {
    const index = buildFolderIndex(subtree);
    const built = buildOrganizeOps([{ id: 'b1', to: '娱乐/影视' }, { id: 'b2', to: '娱乐/影视' }], index);
    const mkdirs = built.ops.filter((o) => o.op === 'mkdir');
    expect(mkdirs).toHaveLength(2);
    expect(mkdirs[0]).toMatchObject({ title: '娱乐', parent: { id: '1' } });
    // 第二级挂第一级建的临时夹
    expect(mkdirs[1]).toMatchObject({ title: '影视' });
    expect((mkdirs[1] as { parent: { temp?: string } }).parent.temp).toBe((mkdirs[0] as { temp: string }).temp);

    const moves = built.ops.filter((o) => o.op === 'move');
    expect(moves).toHaveLength(1);
    expect((moves[0] as { ids: string[] }).ids.sort()).toEqual(['b1', 'b2']);
    expect((moves[0] as { parent: { temp?: string } }).parent.temp).toBe((mkdirs[1] as { temp: string }).temp);
    expect(built.created).toBe(2);
  });

  test('同一目标合并成一个 move，不重复计数', () => {
    const index = buildFolderIndex(subtree);
    const built = buildOrganizeOps(
      [
        { id: 'b1', to: '学习' },
        { id: 'b2', to: '学习' },
        { id: 'b1', to: '学习' },
      ],
      index,
    );
    expect(built.ops).toHaveLength(1);
    expect((built.ops[0] as { ids: string[] }).ids).toEqual(['b1', 'b2']);
    expect(built.moved).toBe(2);
  });

  test('空目标路径被跳过并记账', () => {
    const built = buildOrganizeOps([{ id: 'b1', to: '' }], buildFolderIndex(subtree));
    expect(built.ops).toHaveLength(0);
    expect(built.skipped).toHaveLength(1);
  });

  // 回归：temp 必须满足 OpSchema 的 ^[A-Za-z0-9_-]+$。中文路径曾把 temp 拼坏，
  // 计划在 zod 层就被拒（"ops.0.temp: Invalid"），侧边栏只看到一行人话错误。
  test('temp 是合法 ASCII 标识，不把中文路径带进去', () => {
    const built = buildOrganizeOps([{ id: 'b1', to: '娱乐/影视/纪录片' }], buildFolderIndex(subtree));
    const temps = built.ops.flatMap((o) => {
      if (o.op === 'mkdir') return [o.temp];
      return 'temp' in o.parent ? [o.parent.temp] : [];
    });
    expect(temps.length).toBeGreaterThan(0);
    for (const t of temps) expect(t).toMatch(/^[A-Za-z0-9_-]+$/);
    // 同一路径复用同一个 temp，不能重复建夹
    expect(new Set(temps).size).toBe(3);
    expect(built.created).toBe(3);
  });
});

describe('previewOrganize（只建计划，不动书签）', () => {
  function deps(overrides: {
    proposals?: Array<{ id: string; to: string }>;
    scanned?: number;
    /** 每次都拒绝（模拟 LOCKED 这类没有逃生开关的） */
    rejected?: boolean;
    /** 第一次按守卫拒绝，放行后成功（模拟碎夹） */
    guardThenOk?: boolean;
  } = {}) {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    let planCalls = 0;
    const plan = async (name: string, args: Record<string, unknown>): Promise<PlanToolResult> => {
      calls.push({ name, args });
      if (name === 'bookmark_plan') {
        planCalls++;
        const blocked = overrides.rejected || (overrides.guardThenOk && planCalls === 1);
        if (blocked) {
          return {
            content: [{ type: 'text', text: '计划被防"瞎忙"规则拦下（未做任何变更，1 处）：- op[0] mkdir: 新建夹不足 3 条会制造碎夹' }],
            isError: true,
          };
        }
        return ok({
          plan_id: 'p_test',
          op_count: 1,
          diff: [{ kind: 'move', title: '某书签', from: '收藏夹栏', to: '收藏夹栏/开发/代码托管' }],
        });
      }
      return ok({ undo_id: 'u_test' });
    };
    return {
      calls,
      deps: {
        sweep: async (): Promise<ToolCallResponse> => ({
          status: 'success',
          data: {
            scanned: overrides.scanned ?? 10,
            proposed_moves: (overrides.proposals ?? [{ id: 'b1', to: '开发/代码托管' }]).length,
            unmatched: 7,
            already_inside_taxonomy: 2,
            proposals: overrides.proposals ?? [{ id: 'b1', to: '开发/代码托管' }],
          },
        }),
        subtree: async () => subtree,
        plan,
      },
    };
  }

  test('★ 只建计划：不调用 apply，返回 planId 与 diff', async () => {
    const { calls, deps: d } = deps();
    const out = await previewOrganize(d);
    expect(out.ok).toBe(true);
    expect(out.planId).toBe('p_test');
    expect(out.moved).toBe(1);
    expect(out.diff).toHaveLength(1);
    expect(out.diff[0]!.to).toBe('收藏夹栏/开发/代码托管');
    expect(calls.map((c) => c.name)).toEqual(['bookmark_plan']);
    expect(out.text).toContain('确认后点「应用」');
  });

  test('统计与目标分布来自一次 sweep', async () => {
    const { deps: d } = deps({
      proposals: [
        { id: 'b1', to: '开发/代码托管' },
        { id: 'b2', to: '开发/代码托管' },
        { id: 'b3', to: '学习' },
      ],
    });
    const out = await previewOrganize(d);
    expect(out.stats.scanned).toBe(10);
    expect(out.stats.unmatched).toBe(7);
    expect(out.stats.inside).toBe(2);
    const dev = out.targets.find((t) => t.path === '开发/代码托管');
    expect(dev?.count).toBe(2);
  });

  test('默认不放行守卫；显式 allowGuards 才带上开关', async () => {
    const a = deps();
    await previewOrganize(a.deps);
    expect(a.calls[0]!.args.allow_small_folders).toBeUndefined();
    expect(a.calls[0]!.args.allow_recent_move).toBeUndefined();

    const b = deps();
    await previewOrganize(b.deps, { allowGuards: true });
    expect(b.calls[0]!.args.allow_small_folders).toBe(true);
    expect(b.calls[0]!.args.allow_recent_move).toBe(true);
  });

  test('守卫拦下但可放行：自动重试一次，预览照常给出并标注放行', async () => {
    const { calls, deps: d } = deps({ guardThenOk: true });
    const out = await previewOrganize(d);
    expect(out.ok).toBe(true);
    expect(out.autoAllowed).toBe(true);
    expect(out.planId).toBe('p_test');
    expect(out.text).toContain('放行');
    expect(calls.map((c) => c.name)).toEqual(['bookmark_plan', 'bookmark_plan']);
    expect(calls[0]!.args.allow_small_folders).toBeUndefined();
    expect(calls[1]!.args.allow_small_folders).toBe(true);
    expect(calls[1]!.args.allow_recent_move).toBe(true);
  });

  test('冻结区这类没有逃生开关的：重试也失败，如实报错', async () => {
    const { calls, deps: d } = deps({ rejected: true });
    const out = await previewOrganize(d);
    expect(out.ok).toBe(false);
    expect(out.guardError).toContain('防');
    expect(out.text).toContain('建计划被拒绝');
    expect(calls.map((c) => c.name)).toEqual(['bookmark_plan', 'bookmark_plan']);
  });

  test('没有建议时不建计划', async () => {
    const { calls, deps: d } = deps({ proposals: [] });
    const out = await previewOrganize(d);
    expect(out.ok).toBe(true);
    expect(out.text).toContain('已是最新状态');
    expect(calls).toHaveLength(0);
  });
});

describe('applyOrganize', () => {
  test('应用预览计划并返回 undo_id', async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const plan = async (name: string, args: Record<string, unknown>): Promise<PlanToolResult> => {
      calls.push({ name, args });
      return ok({ undo_id: 'u_1' });
    };
    const out = await applyOrganize(plan, 'p_1');
    expect(out.ok).toBe(true);
    expect(out.undoId).toBe('u_1');
    expect(calls).toEqual([{ name: 'bookmark_plan_apply', args: { plan_id: 'p_1' } }]);
  });

  test('没有 planId 时直接失败，不调工具', async () => {
    const calls: string[] = [];
    const plan = async (name: string): Promise<PlanToolResult> => {
      calls.push(name);
      return ok({});
    };
    const out = await applyOrganize(plan, '');
    expect(out.ok).toBe(false);
    expect(calls).toHaveLength(0);
  });
});

describe('buildAgentPrompt', () => {
  test('带上当前统计，可直接粘给 agent', () => {
    const text = buildAgentPrompt({ bookmarks: 384, folders: 24, inbox: 3 });
    expect(text).toContain('384 条书签');
    expect(text).toContain('24 个文件夹');
    expect(text).toContain('待归类 3 条');
    expect(text).toContain('bookmark_plan');
    expect(text).toContain('确认后再应用');
  });

  test('没有待归类时不带那半句', () => {
    expect(buildAgentPrompt({ bookmarks: 10, folders: 2, inbox: 0 })).not.toContain('待归类');
  });
});

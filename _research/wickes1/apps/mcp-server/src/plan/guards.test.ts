/**
 * 防"瞎忙"四条守卫的单元测试。
 * 这些都发生在"计划尚未执行"时：守卫生效 = 书签零变化。
 */
import { describe, expect, test } from 'bun:test';
import { buildIndex } from './tree.js';
import { checkPlanGuards } from './guards.js';
import type { PlanInput } from './schema.js';

function makeIndex() {
  return buildIndex([
    {
      id: '0',
      title: '',
      children: [
        {
          id: '1',
          title: '收藏夹栏',
          children: [
            {
              id: 'f1',
              title: '开发',
              children: [
                { id: 'b1', title: 'A', url: 'https://a.test' },
                { id: 'b2', title: 'B', url: 'https://b.test' },
                { id: 'b3', title: 'C', url: 'https://c.test' },
              ],
            },
            { id: 'b4', title: 'X', url: 'https://x.test' },
          ],
        },
        { id: '2', title: '其他收藏夹', children: [] },
      ],
    },
  ]);
}

const plan = (ops: PlanInput['ops'], extra: Partial<PlanInput> = {}): PlanInput => ({ ops, ...extra });

describe('① 零变更拒绝', () => {
  test('移到它已经在的位置 → NO_CHANGE', () => {
    const index = makeIndex();
    const r = checkPlanGuards(plan([{ op: 'move', ids: ['b1'], parent: { id: 'f1' } }]), index);
    expect(r.ok).toBe(false);
    expect(r.issues.map((i) => i.code)).toContain('NO_CHANGE');
  });

  test('改标题成原来的值 → NO_CHANGE', () => {
    const index = makeIndex();
    const r = checkPlanGuards(plan([{ op: 'update', id: 'b1', title: 'A' }]), index);
    expect(r.ok).toBe(false);
    expect(r.issues[0]?.code).toBe('NO_CHANGE');
  });

  test('真移动不算空转', () => {
    const index = makeIndex();
    const r = checkPlanGuards(plan([{ op: 'move', ids: ['b1'], parent: { id: '2' } }]), index);
    expect(r.ok).toBe(true);
  });
});

describe('② 单夹最小规模（<3 条）', () => {
  test('新夹只放 1 条 → SMALL_FOLDER', () => {
    const index = makeIndex();
    const r = checkPlanGuards(
      plan([
        { op: 'mkdir', temp: 'n', parent: { id: '1' }, title: '新夹' },
        { op: 'move', ids: ['b1'], parent: { temp: 'n' } },
      ]),
      index,
    );
    expect(r.ok).toBe(false);
    expect(r.issues.some((i) => i.code === 'SMALL_FOLDER')).toBe(true);
    expect(r.smallFolders[0]?.items).toBe(1);
  });

  test('放行开关 allow_small_folders:true 可以通过', () => {
    const index = makeIndex();
    const r = checkPlanGuards(
      plan(
        [
          { op: 'mkdir', temp: 'n', parent: { id: '1' }, title: '新夹' },
          { op: 'move', ids: ['b1'], parent: { temp: 'n' } },
        ],
        { allow_small_folders: true },
      ),
      index,
    );
    expect(r.ok).toBe(true);
  });

  test('放满 3 条就合格', () => {
    const index = makeIndex();
    const r = checkPlanGuards(
      plan([
        { op: 'mkdir', temp: 'n', parent: { id: '1' }, title: '新夹' },
        { op: 'move', ids: ['b1', 'b2', 'b3'], parent: { temp: 'n' } },
      ]),
      index,
    );
    expect(r.ok).toBe(true);
  });
});

describe('③ 冻结区', () => {
  test('移动冻结区里的节点 → LOCKED', () => {
    const index = makeIndex();
    const r = checkPlanGuards(plan([{ op: 'move', ids: ['b1'], parent: { id: '2' } }]), index, {
      lockedFolderIds: new Set(['f1']),
    });
    expect(r.ok).toBe(false);
    expect(r.issues[0]?.code).toBe('LOCKED');
  });

  test('往冻结区里移东西 → LOCKED', () => {
    const index = makeIndex();
    const r = checkPlanGuards(plan([{ op: 'move', ids: ['b4'], parent: { id: 'f1' } }]), index, {
      lockedFolderIds: new Set(['f1']),
    });
    expect(r.ok).toBe(false);
  });

  test('删除冻结区里的书签 → LOCKED', () => {
    const index = makeIndex();
    const r = checkPlanGuards(plan([{ op: 'delete', ids: ['b2'] }]), index, {
      lockedFolderIds: new Set(['f1']),
    });
    expect(r.ok).toBe(false);
  });

  test('冻结区外的操作不受影响', () => {
    const index = makeIndex();
    const r = checkPlanGuards(plan([{ op: 'move', ids: ['b4'], parent: { id: '2' } }]), index, {
      lockedFolderIds: new Set(['f1']),
    });
    expect(r.ok).toBe(true);
  });
});

describe('④ 7 天防抖', () => {
  const now = Date.parse('2026-12-03T10:00:00.000Z');
  const yesterday = new Date(now - 86_400_000).toISOString();
  const longAgo = new Date(now - 30 * 86_400_000).toISOString();

  test('一天前移过的书签 → TOO_RECENT', () => {
    const index = makeIndex();
    const r = checkPlanGuards(plan([{ op: 'move', ids: ['b1'], parent: { id: '2' } }]), index, {
      recentMoves: new Map([['b1', yesterday]]),
      now,
    });
    expect(r.ok).toBe(false);
    expect(r.issues[0]?.code).toBe('TOO_RECENT');
  });

  test('30 天前移过 → 不拦', () => {
    const index = makeIndex();
    const r = checkPlanGuards(plan([{ op: 'move', ids: ['b1'], parent: { id: '2' } }]), index, {
      recentMoves: new Map([['b1', longAgo]]),
      now,
    });
    expect(r.ok).toBe(true);
  });

  test('allow_recent_move:true 放行', () => {
    const index = makeIndex();
    const r = checkPlanGuards(plan([{ op: 'move', ids: ['b1'], parent: { id: '2' } }], { allow_recent_move: true }), index, {
      recentMoves: new Map([['b1', yesterday]]),
      now,
    });
    expect(r.ok).toBe(true);
  });

  test('显式批量操作可以关掉防抖（applyDebounce:false）', () => {
    const index = makeIndex();
    const r = checkPlanGuards(plan([{ op: 'move', ids: ['b1'], parent: { id: '2' } }]), index, {
      recentMoves: new Map([['b1', yesterday]]),
      now,
      applyDebounce: false,
    });
    expect(r.ok).toBe(true);
  });
});

describe('标签 op 的空转判定', () => {
  test('加一个已经有的标签 → NO_CHANGE', () => {
    const index = makeIndex();
    const r = checkPlanGuards(plan([{ op: 'tag', ids: ['b1'], add: ['官方'] }]), index, {
      tags: new Map([['https://a.test/', ['官方']]]),
    });
    expect(r.ok).toBe(false);
    expect(r.issues[0]?.code).toBe('NO_CHANGE');
  });

  test('加一个新标签 → 不是空转', () => {
    const index = makeIndex();
    const r = checkPlanGuards(plan([{ op: 'tag', ids: ['b1'], add: ['教程'] }]), index, {
      tags: new Map([['https://a.test/', ['官方']]]),
    });
    expect(r.ok).toBe(true);
  });
});
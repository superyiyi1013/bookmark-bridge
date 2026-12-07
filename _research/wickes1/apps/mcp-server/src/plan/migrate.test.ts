/**
 * 体系迁移的测试：规则命中的按规则搬、命不中的进兜底、已在体系内的不动。
 * 产物同样必须是一份合法计划。
 */
import { describe, expect, test } from 'bun:test';
import { buildIndex } from './tree.js';
import { buildMigrationOps } from './migrate.js';
import { validatePlan } from './validate.js';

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
            { id: 'g1', title: 'GitHub', url: 'https://github.com/x' },
            { id: 'u1', title: '某个站', url: 'https://unknown.test' },
            {
              id: 'old',
              title: '旧分类',
              children: [{ id: 'u2', title: '旧分类里的书签', url: 'https://old.test' }],
            },
            { id: 'dev', title: '开发', children: [{ id: 'd1', title: '已在体系内', url: 'https://inside.test' }] },
          ],
        },
        { id: '2', title: '其他收藏夹', children: [] },
      ],
    },
  ]);
}

describe('buildMigrationOps', () => {
  test('规则命中 → 规则路径；其余 → 兜底；已在体系内不动', () => {
    const index = makeIndex();
    const result = buildMigrationOps(index, {
      topLevels: ['开发', '其他'],
      matched: [{ id: 'g1', to: '开发/代码托管' }],
      unmatched: ['u1', 'u2', 'd1'],
      catchAll: '其他',
      rootId: '1',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(validatePlan({ ops: result.ops }, index).ok).toBe(true);

    // 开发/代码托管 与 其他 都要建出来
    const mkdirs = result.ops.filter((o) => o.op === 'mkdir').map((o) => (o.op === 'mkdir' ? o.title : ''));
    expect(mkdirs).toContain('开发');
    expect(mkdirs).toContain('代码托管');
    expect(mkdirs).toContain('其他');

    // d1 已在体系内：不产生针对它的 move
    expect(result.ops.some((o) => o.op === 'move' && o.ids.includes('d1'))).toBe(false);
    expect(result.stats.alreadyInside).toBe(1);
    expect(result.stats.movedToRule).toBe(1);
    expect(result.stats.movedToCatchAll).toBe(2);
  });

  test('规则目标不在新体系下 → 跳过并计入 skipped，不硬塞', () => {
    const index = makeIndex();
    const result = buildMigrationOps(index, {
      topLevels: ['开发', '其他'],
      matched: [{ id: 'g1', to: '编程/代码' }], // 顶层"编程"不在新体系
      unmatched: [],
      catchAll: '其他',
      rootId: '1',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.stats.skipped).toBe(1);
    expect(result.ops.length).toBe(0);
  });

  test('兜底分类不在顶层 → 直接报错', () => {
    const index = makeIndex();
    const result = buildMigrationOps(index, {
      topLevels: ['开发'],
      matched: [],
      unmatched: [],
      catchAll: '其他',
      rootId: '1',
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain('兜底分类');
  });

  test('超过单计划上限 → 明确报错', () => {
    const index = makeIndex();
    const result = buildMigrationOps(
      index,
      {
        topLevels: ['开发', '其他'],
        matched: [],
        unmatched: ['u1', 'u2', 'g1', 'd1'],
        catchAll: '其他',
      rootId: '1',
      },
      1,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain('超过单计划上限');
  });
});
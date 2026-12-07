/**
 * 快照恢复的测试：产物必须是一份**合法计划**，且差异方向正确。
 * 真正执行在 file-mode.test.ts 的端到端里验证。
 */
import { describe, expect, test } from 'bun:test';
import { buildIndex } from './tree.js';
import { buildRestoreOps } from './restore.js';
import { validatePlan } from './validate.js';
import type { Snapshot } from './snapshot-store.js';

function node(id: string, parentId: string | null, index: number, title: string, url?: string) {
  return { id, parentId, index, title, ...(url ? { url } : {}) };
}

/** 快照：收藏夹栏/开发 [A, B]；其他收藏夹 [C] */
const snapshot: Snapshot = {
  id: 's1',
  createdAt: '2026-12-01T00:00:00.000Z',
  nodes: [
    node('1', '0', 0, '收藏夹栏'),
    node('f1', '1', 0, '开发'),
    node('a', 'f1', 0, 'A', 'https://a.test'),
    node('b', 'f1', 1, 'B', 'https://b.test'),
    node('2', '0', 1, '其他收藏夹'),
    node('c', '2', 0, 'C', 'https://c.test'),
  ],
};

describe('buildRestoreOps', () => {
  test('当前结构偏移 → 生成正确的 移动/新建/删除夹', () => {
    // 当前：收藏夹栏/[开发[A], 新夹[C]]；其他收藏夹 空
    const index = buildIndex([
      {
        id: '0',
        title: '',
        children: [
          {
            id: '1',
            title: '收藏夹栏',
            children: [
              { id: 'f1', title: '开发', children: [{ id: 'a', title: 'A', url: 'https://a.test' }] },
              { id: 'f9', title: '新夹', children: [{ id: 'c', title: 'C', url: 'https://c.test' }] },
            ],
          },
          { id: '2', title: '其他收藏夹', children: [] },
        ],
      },
    ]);

    const result = buildRestoreOps(index, snapshot);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // 校验必须通过（计划能真正落地）
    expect(validatePlan({ ops: result.ops }, index).ok).toBe(true);

    const kinds = result.ops.map((o) => o.op);
    expect(kinds).toContain('move'); // C 回到 其他收藏夹
    expect(kinds).toContain('create'); // B 重建
    expect(kinds).toContain('delete_folder'); // 新夹多出来
    expect(result.stats.moved).toBe(1);
    expect(result.stats.created).toBe(1);
    expect(result.stats.foldersDeleted).toBe(1);
  });

  test('快照里有、当前没有的文件夹会先建出来', () => {
    const snapWithSub: Snapshot = {
      ...snapshot,
      nodes: [
        ...snapshot.nodes,
        node('f2', 'f1', 2, 'STM32'),
        node('d', 'f2', 0, 'D', 'https://d.test'),
      ],
    };
    const index = buildIndex([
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
                  { id: 'a', title: 'A', url: 'https://a.test' },
                  { id: 'b', title: 'B', url: 'https://b.test' },
                ],
              },
            ],
          },
          { id: '2', title: '其他收藏夹', children: [{ id: 'c', title: 'C', url: 'https://c.test' }] },
        ],
      },
    ]);

    const result = buildRestoreOps(index, snapWithSub);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(validatePlan({ ops: result.ops }, index).ok).toBe(true);
    expect(result.ops.some((o) => o.op === 'mkdir' && o.title === 'STM32')).toBe(true);
    expect(result.ops.some((o) => o.op === 'create' && o.url === 'https://d.test')).toBe(true);
  });

  test('超过单计划上限时明确报错，而不是悄悄截断', () => {
    // 根夹要存在：原生产不出"在根容器下建夹"这种非法计划
    const index = buildIndex([
      {
        id: '0',
        title: '',
        children: [
          { id: '1', title: '收藏夹栏', children: [] },
          { id: '2', title: '其他收藏夹', children: [] },
        ],
      },
    ]);
    const result = buildRestoreOps(index, snapshot, 2);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain('超过单计划上限');
  });

  test('结构完全一致时产出空计划', () => {
    const snap: Snapshot = {
      id: 's0',
      createdAt: '',
      nodes: [
        { id: '1', parentId: '0', index: 0, title: '收藏夹栏' },
        { id: 'a', parentId: '1', index: 0, title: 'A', url: 'https://a.test' },
        { id: '2', parentId: '0', index: 1, title: '其他收藏夹' },
      ],
    };
    const index = buildIndex([
      {
        id: '0',
        title: '',
        children: [
          { id: '1', title: '收藏夹栏', children: [{ id: 'a', title: 'A', url: 'https://a.test' }] },
          { id: '2', title: '其他收藏夹', children: [] },
        ],
      },
    ]);
    const result = buildRestoreOps(index, snap);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.ops).toEqual([]);
  });
});
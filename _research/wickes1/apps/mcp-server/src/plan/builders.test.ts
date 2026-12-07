/**
 * builders 的单元测试 —— 只用 buildIndex + 手写树，不连浏览器。
 *
 * 这些断言回答的是「这个高层意图到底会展开成哪些 op」。
 * op 的合法性与可撤销性由 plan.test.ts 覆盖，这里只管翻译对不对。
 */
import { describe, expect, test } from 'bun:test';
import { buildIndex, type BookmarkIndex } from './tree.js';
import { buildDedupeOps, buildDeleteFolderOps, buildMergeOps } from './builders.js';

// ---------------- 手写树 ----------------
//
// 收藏夹栏(1)
//   工作(A)
//     A1  https://dup.test       <- 三处同 URL
//     A2  https://only-a.test
//   归档(B)
//     B1  https://dup.test
//     B2  https://dup.test
//   空夹(C)
// 其他收藏夹(2)
//   杂项(D)
//     D1  https://dup.test
//     D2  https://other.test

const TREE = [
  {
    id: '1',
    title: '收藏夹栏',
    children: [
      {
        id: 'A',
        title: '工作',
        children: [
          { id: 'a1', title: 'A1', url: 'https://dup.test' },
          { id: 'a2', title: 'A2', url: 'https://only-a.test' },
        ],
      },
      {
        id: 'B',
        title: '归档',
        children: [
          { id: 'b1', title: 'B1', url: 'https://dup.test' },
          { id: 'b2', title: 'B2', url: 'https://dup.test' },
        ],
      },
      { id: 'C', title: '空夹', children: [] },
    ],
  },
  {
    id: '2',
    title: '其他收藏夹',
    children: [
      {
        id: 'D',
        title: '杂项',
        children: [
          { id: 'd1', title: 'D1', url: 'https://dup.test' },
          { id: 'd2', title: 'D2', url: 'https://other.test' },
        ],
      },
    ],
  },
];

// buildIndex 接受任何带 children 的原始树；此处只是补齐类型
const index: BookmarkIndex = buildIndex(TREE as never);

function expectError(r: ReturnType<typeof buildDeleteFolderOps>) {
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.error.length).toBeGreaterThan(0);
}

// ---------------- 删除文件夹 ----------------

describe('buildDeleteFolderOps', () => {
  test('合法文件夹展开成一条 delete_folder op，note 里带内容数', () => {
    const r = buildDeleteFolderOps(index, 'A');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.ops).toEqual([{ op: 'delete_folder', ids: ['A'] }]);
    expect(r.note).toContain('工作');
    expect(r.note).toContain('2 项');
  });

  test('空文件夹也能删（内容数 0）', () => {
    const r = buildDeleteFolderOps(index, 'C');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.note).toContain('0 项');
  });

  test('不存在的 id 被拒', () => {
    expectError(buildDeleteFolderOps(index, 'nope'));
  });

  test('书签不是文件夹，被拒', () => {
    const r = buildDeleteFolderOps(index, 'a1');
    expectError(r);
    if (!r.ok) expect(r.error).toContain('书签');
  });

  test('根文件夹 0/1/2 一律被拒', () => {
    for (const root of ['0', '1', '2']) expectError(buildDeleteFolderOps(index, root));
  });

  test('空 id 被拒', () => {
    expectError(buildDeleteFolderOps(index, '   '));
  });
});

// ---------------- 合并文件夹 ----------------

describe('buildMergeOps', () => {
  test('搬空源夹并删源：先 move，再 delete_folder', () => {
    const r = buildMergeOps(index, { sourceId: 'A', targetId: 'B', deleteSource: true });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.ops).toEqual([
      { op: 'move', ids: ['a1', 'a2'], parent: { id: 'B' } },
      { op: 'delete_folder', ids: ['A'] },
    ]);
    expect(r.note).toContain('移动 2 项');
    expect(r.note).toContain('删除源文件夹');
  });

  test('不删源时只有 move', () => {
    const r = buildMergeOps(index, { sourceId: 'A', targetId: 'B' });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.ops).toEqual([{ op: 'move', ids: ['a1', 'a2'], parent: { id: 'B' } }]);
  });

  test('去重合并：目标已有的 URL 不搬、进 delete，顺序是 move → delete → delete_folder', () => {
    const r = buildMergeOps(index, { sourceId: 'A', targetId: 'B', deduplicate: true, deleteSource: true });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.ops).toEqual([
      { op: 'move', ids: ['a2'], parent: { id: 'B' } },
      { op: 'delete', ids: ['a1'] },
      { op: 'delete_folder', ids: ['A'] },
    ]);
  });

  test('去重时目标子树里的 URL 才算数：B 自己就是重复源，不会被误判', () => {
    // 源 B 的两条都是 dup.test，目标 A 里已有 dup.test（a1）
    const r = buildMergeOps(index, { sourceId: 'B', targetId: 'A', deduplicate: true });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.ops).toEqual([{ op: 'delete', ids: ['b1', 'b2'] }]);
  });

  test('目标在源的子树内被拒', () => {
    const r = buildMergeOps(index, { sourceId: '1', targetId: 'A' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('子树');
  });

  test('source 与 target 相同被拒', () => {
    expectError(buildMergeOps(index, { sourceId: 'A', targetId: 'A' }));
  });

  test('源或目标不存在被拒', () => {
    expectError(buildMergeOps(index, { sourceId: 'ghost', targetId: 'B' }));
    expectError(buildMergeOps(index, { sourceId: 'A', targetId: 'ghost' }));
  });

  test('源或目标是书签被拒', () => {
    expectError(buildMergeOps(index, { sourceId: 'a1', targetId: 'B' }));
    expectError(buildMergeOps(index, { sourceId: 'A', targetId: 'b1' }));
  });

  test('空源夹：只剩"删源"那一条 op', () => {
    const r = buildMergeOps(index, { sourceId: 'C', targetId: 'A', deleteSource: true });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // 空夹也有"删源"这一条
    expect(r.ops).toEqual([{ op: 'delete_folder', ids: ['C'] }]);
  });
});

// ---------------- 去重 ----------------

describe('buildDedupeOps', () => {
  test('既没 folder_id 也没 scope:"global" 直接报错', () => {
    const r = buildDedupeOps(index, {});
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('folder_id');
  });

  test('范围内没有重复时返回 ok:true + 空 ops（不算错误）', () => {
    const r = buildDedupeOps(index, { folderId: 'A' });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.ops).toEqual([]);
  });

  test('keep=first：保留 (路径,位置) 最小的一条', () => {
    const r = buildDedupeOps(index, { folderId: '1', keep: 'first' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.ops).toEqual([{ op: 'delete', ids: ['b1', 'b2'] }]);
    expect(r.note).toContain('keep=first');
  });

  test('keep=last：保留最大的一条', () => {
    const r = buildDedupeOps(index, { folderId: '1', keep: 'last' });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.ops).toEqual([{ op: 'delete', ids: ['a1', 'b1'] }]);
  });

  test('global 去重会跨根夹合并同一 URL', () => {
    const r = buildDedupeOps(index, { scope: 'global', keep: 'first' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.ops).toEqual([{ op: 'delete', ids: ['a1', 'b1', 'b2'] }]);
    expect(r.note).toContain('全库');
  });

  test('只在一个 delete op 里打包所有重复项', () => {
    const r = buildDedupeOps(index, { scope: 'global', keep: 'last' });
    if (!r.ok) throw new Error(r.error);
    expect(r.ops.length).toBe(1);
    expect(r.ops[0].op).toBe('delete');
  });

  test('作用域 id 不存在 / 不是文件夹被拒', () => {
    expectError(buildDedupeOps(index, { folderId: 'ghost' }));
    expectError(buildDedupeOps(index, { folderId: 'a1' }));
  });
});
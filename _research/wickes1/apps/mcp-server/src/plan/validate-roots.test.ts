/**
 * 根文件夹判定的回归测试（坑 P17）。
 *
 * 真实事故：某 profile 里「其他收藏夹」的 id 是 **259**，而恰好有一条书签的 id 是 **2**。
 * 旧代码把 0/1/2 硬编码成根文件夹，于是那条书签被当成根、拒绝移动，整份整理计划被拒。
 *
 * 判据应该是结构性的：根文件夹 = 没有 parentId。
 */
import { describe, expect, test } from 'bun:test';
import { buildIndex } from './tree.js';
import { validatePlan } from './validate.js';
import type { Op } from './schema.js';

// 与扩展真实返回的树同形：顶层就是根文件夹本身（不带 0 容器）
const raw = [
  {
    id: '1',
    title: '收藏夹栏',
    children: [{ id: '2', title: '微信搜索', url: 'https://weixin.sogou.com/' }],
  },
  { id: '259', title: '其他收藏夹', children: [] },
];

const index = buildIndex(raw as never);

const plan = (ops: Op[]) => ({ ops, note: 'roots' });

describe('根文件夹识别不靠硬编码 id', () => {
  test('书签 id 恰好是 2 也能移动（旧代码会误判为根）', () => {
    const res = validatePlan(plan([{ op: 'move', ids: ['2'], parent: { id: '259' } }]), index);
    expect(res.ok).toBe(true);
  });

  test('真正的根文件夹（259）拒绝移动', () => {
    const res = validatePlan(plan([{ op: 'move', ids: ['259'], parent: { id: '1' } }]), index);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.errors[0]!.message).toContain('根文件夹');
  });

  test('收藏夹栏（1）同样受保护', () => {
    const res = validatePlan(plan([{ op: 'move', ids: ['1'], parent: { id: '259' } }]), index);
    expect(res.ok).toBe(false);
  });

  test('根文件夹不能被删除', () => {
    const res = validatePlan(plan([{ op: 'delete_folder', ids: ['259'] }]), index);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.errors[0]!.message).toContain('根文件夹');
  });
});
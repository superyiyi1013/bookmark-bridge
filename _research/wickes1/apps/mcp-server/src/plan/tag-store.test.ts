/**
 * URL 归一化 + 标签存储测试。
 * 归一化错了会把本该不同的书签合成一条，比不归一化更糟，所以边界要钉住。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeUrl, hostOf } from './url.js';
import { applyTagDelta, allTags, readTagIndex, tagsFor } from './tag-store.js';
import { setStoreDir } from './store.js';

const dirs: string[] = [];

function useTempStore(): void {
  const dir = mkdtempSync(join(tmpdir(), 'bm-tags-'));
  dirs.push(dir);
  setStoreDir(dir);
}

afterEach(() => {
  setStoreDir(null);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('normalizeUrl', () => {
  test('去掉锚点与跟踪参数', () => {
    expect(normalizeUrl('https://a.test/p?utm_source=x&q=1&fbclid=y#top')).toBe('https://a.test/p?q=1');
  });

  test('路径大小写保留（不能整体小写）', () => {
    expect(normalizeUrl('https://a.test/API/Users')).toBe('https://a.test/API/Users');
  });

  test('根路径与非根路径的末尾斜杠统一', () => {
    expect(normalizeUrl('https://a.test')).toBe('https://a.test/');
    expect(normalizeUrl('https://a.test/docs/')).toBe('https://a.test/docs');
  });

  test('非 URL 原样返回，不抛错', () => {
    expect(normalizeUrl('chrome://bookmarks/')).toBe('chrome://bookmarks/');
    expect(normalizeUrl('不是网址')).toBe('不是网址');
  });

  test('hostOf 只取 host（审计日志用）', () => {
    expect(hostOf('https://a.test/x?token=1')).toBe('a.test');
    expect(hostOf('不是网址')).toBe('');
  });
});

describe('标签存储', () => {
  test('加/删标签以归一化 URL 为主键', () => {
    useTempStore();
    const raw = 'https://a.test/p?utm_medium=x';
    applyTagDelta(new Map([[raw, ['官方', '教程']]]), new Map());

    const index = readTagIndex();
    expect(Object.keys(index.byUrl)).toEqual(['https://a.test/p']);
    expect(tagsFor(index, 'https://a.test/p')).toEqual(['官方', '教程']);

    // 用带跟踪参数的原始 URL 也能查到
    expect(tagsFor(index, raw)).toEqual(['官方', '教程']);
  });

  test('删光后条目消失；重复添加去重', () => {
    useTempStore();
    applyTagDelta(new Map([['https://b.test', ['x', 'x']]]), new Map());
    expect(readTagIndex().byUrl['https://b.test/']).toEqual(['x']);

    applyTagDelta(new Map(), new Map([['https://b.test', ['x']]]));
    expect(readTagIndex().byUrl['https://b.test/']).toBeUndefined();
  });

  test('allTags 统计出现次数并排序', () => {
    useTempStore();
    applyTagDelta(new Map([['https://1.test', ['常用']]]), new Map());
    applyTagDelta(new Map([['https://2.test', ['常用', '教程']]]), new Map());
    const overview = allTags();
    expect(overview[0]).toEqual({ tag: '常用', count: 2 });
    expect(overview.some((t) => t.tag === '教程' && t.count === 1)).toBe(true);
  });
});
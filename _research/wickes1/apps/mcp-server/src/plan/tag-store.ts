/**
 * 标签存储 —— 浏览器没有标签，所以标签住在 bridge 侧。
 *
 * 主键是**归一化 URL**（见 url.ts），不是书签 id：
 * 任一浏览器重建节点都会换 id，而 URL 是唯一能跨"删了再导入"存活的标识。
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { storeDir } from './store.js';
import { normalizeUrl } from './url.js';

export interface TagIndex {
  /** 归一化 URL -> 标签（已去重、已排序） */
  byUrl: Record<string, string[]>;
}

const MAX_TAGS_PER_URL = 20;
const MAX_TAG_LENGTH = 32;

function file(): string {
  return join(storeDir(), 'tags.json');
}

export function readTagIndex(): TagIndex {
  const path = file();
  if (!existsSync(path)) return { byUrl: {} };
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as TagIndex;
    if (!parsed || typeof parsed !== 'object' || typeof parsed.byUrl !== 'object' || parsed.byUrl === null) {
      return { byUrl: {} };
    }
    return parsed;
  } catch {
    return { byUrl: {} };
  }
}

export function writeTagIndex(index: TagIndex): void {
  const path = file();
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(index, null, 2), 'utf-8');
  renameSync(tmp, path);
}

export function sanitizeTag(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ').slice(0, MAX_TAG_LENGTH);
}

export function tagsFor(index: TagIndex, rawUrl: string): string[] {
  return index.byUrl[normalizeUrl(rawUrl)] ?? [];
}

/** 批量加/删；返回受影响的 URL 数。 */
export function applyTagDelta(
  add: Map<string, string[]>,
  remove: Map<string, string[]>,
): { urls: number; added: number; removed: number } {
  const index = readTagIndex();
  let added = 0;
  let removed = 0;
  const touched = new Set<string>();

  const each = (map: Map<string, string[]>, fn: (current: string[], tags: string[]) => string[]) => {
    for (const [rawUrl, tags] of map) {
      const url = normalizeUrl(rawUrl);
      if (!url) continue;
      const current = index.byUrl[url] ?? [];
      const next = fn(current, tags.map(sanitizeTag).filter(Boolean));
      if (next.length === 0) delete index.byUrl[url];
      else index.byUrl[url] = next;
      touched.add(url);
    }
  };

  each(remove, (current, tags) => {
    const next = current.filter((t) => !tags.includes(t));
    removed += current.length - next.length;
    return next;
  });
  each(add, (current, tags) => {
    const next = [...current];
    for (const tag of tags) if (!next.includes(tag)) next.push(tag);
    const capped = next.slice(0, MAX_TAGS_PER_URL).sort();
    added += capped.length - current.length;
    return capped;
  });

  if (touched.size > 0) writeTagIndex(index);
  return { urls: touched.size, added, removed };
}

export function allTags(limit = 100): Array<{ tag: string; count: number }> {
  const index = readTagIndex();
  const counts = new Map<string, number>();
  for (const tags of Object.values(index.byUrl)) {
    for (const tag of tags) counts.set(tag, (counts.get(tag) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag))
    .slice(0, limit);
}
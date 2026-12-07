/**
 * 快照存储 —— 桥侧的"灾备点"。
 *
 * 与撤销的区别（DESIGN §4.3）：撤销用反向 op、保留 id；快照是**灾备**，
 * 恢复时按路径 + URL 重建，id 会变。两者不是一回事，不要互相替代。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { storeDir } from './store.js';
import type { BookmarkIndex } from './tree.js';

export interface SnapshotNode {
  id: string;
  parentId: string | null;
  index: number;
  title: string;
  url?: string;
}

export interface Snapshot {
  id: string;
  createdAt: string;
  note?: string;
  nodes: SnapshotNode[];
}

export interface SnapshotSummary {
  id: string;
  createdAt: string;
  note: string | null;
  bookmarks: number;
  folders: number;
}

const MAX_SNAPSHOTS = 10;

function dir(): string {
  const d = join(storeDir(), 'snapshots');
  if (!existsSync(d)) mkdirSync(d, { recursive: true });
  return d;
}

function newId(): string {
  return `s_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`;
}

export function createSnapshot(index: BookmarkIndex, note?: string): Snapshot {
  const nodes: SnapshotNode[] = [];
  for (const node of index.byId.values()) {
    if (node.id === '0') continue; // 根容器由恢复逻辑重建
    const row: SnapshotNode = { id: node.id, parentId: node.parentId, index: node.index, title: node.title };
    if (node.url !== undefined) row.url = node.url;
    nodes.push(row);
  }
  const snapshot: Snapshot = {
    id: newId(),
    createdAt: new Date().toISOString(),
    ...(note ? { note } : {}),
    nodes,
  };
  const path = join(dir(), `${snapshot.id}.json`);
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(snapshot, null, 2), 'utf-8');
  renameSync(tmp, path);
  prune();
  return snapshot;
}

function prune(): void {
  const files = readdirSync(dir())
    .filter((f) => f.endsWith('.json'))
    .map((f) => ({ f, t: statMtime(join(dir(), f)) }))
    .sort((a, b) => a.t - b.t);
  for (const extra of files.slice(0, Math.max(0, files.length - MAX_SNAPSHOTS))) {
    rmSync(join(dir(), extra.f), { force: true });
  }
}

function statMtime(path: string): number {
  try {
    // 用文件名里的时间戳排序，避免引入 fs.stat
    const raw = /s_([a-z0-9]+)_/.exec(path)?.[1];
    return raw ? parseInt(raw, 36) : 0;
  } catch {
    return 0;
  }
}

export function listSnapshots(): SnapshotSummary[] {
  const out: SnapshotSummary[] = [];
  for (const f of readdirSync(dir()).filter((x) => x.endsWith('.json'))) {
    try {
      const s = JSON.parse(readFileSync(join(dir(), f), 'utf-8')) as Snapshot;
      const bookmarks = s.nodes.filter((n) => n.url !== undefined).length;
      out.push({
        id: s.id,
        createdAt: s.createdAt,
        note: s.note ?? null,
        bookmarks,
        folders: s.nodes.length - bookmarks,
      });
    } catch {
      // 坏文件跳过
    }
  }
  return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function loadSnapshot(id: string): Snapshot | null {
  const path = join(dir(), `${id}.json`);
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf-8')) as Snapshot;
  } catch {
    return null;
  }
}
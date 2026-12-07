/**
 * 快照恢复 —— 把"当前树"同步成"快照那一刻的树"，产物是一份普通计划。
 *
 * 为什么不直接重建：规矩 1 要求所有写入走计划。所以恢复 = 生成 mkdir/move/create/
 * delete/delete_folder 的组合，走同一条 计划 → 应用 → 撤销 通道。
 *
 * 匹配规则（按路径 + URL）：
 *  - 快照里有、当前没有的文件夹 → 建
 *  - 快照里有、当前没有的书签 → 建
 *  - 两边都有但位置不同 → 移
 *  - 当前有、快照没有 → 删（书签逐个删；文件夹整棵删，只删最外层）
 */
import type { Op, ParentRef } from './schema.js';
import { MAX_OPS } from './schema.js';
import type { BookmarkIndex } from './tree.js';
import type { Snapshot, SnapshotNode } from './snapshot-store.js';

export interface RestoreStats {
  foldersCreated: number;
  foldersDeleted: number;
  moved: number;
  created: number;
  deleted: number;
}

export type RestorePlan =
  | { ok: true; ops: Op[]; stats: RestoreStats }
  | { ok: false; error: string };

const ROOT = '0';

export function buildRestoreOps(index: BookmarkIndex, snapshot: Snapshot, maxOps = MAX_OPS): RestorePlan {
  const snapshotNodes = new Map<string, SnapshotNode>(snapshot.nodes.map((n) => [n.id, n]));
  const snapChildren = new Map<string, SnapshotNode[]>();
  for (const node of snapshot.nodes) {
    const parent = node.parentId ?? ROOT;
    const list = snapChildren.get(parent) ?? [];
    list.push(node);
    snapChildren.set(parent, list);
  }
  for (const list of snapChildren.values()) list.sort((a, b) => a.index - b.index);

  // ---- 快照侧：文件夹路径 + 书签清单 ----
  const targetFolderPaths = new Set<string>();
  const snapshotBookmarks: Array<{ path: string; title: string; url: string }> = [];

  const walkSnap = (parentId: string, parentPath: string): void => {
    for (const node of snapChildren.get(parentId) ?? []) {
      const isFolder = node.url === undefined;
      const path = isFolder ? (parentPath ? `${parentPath}/${node.title}` : node.title) : parentPath;
      if (isFolder) {
        targetFolderPaths.add(path);
        walkSnap(node.id, path);
      } else {
        snapshotBookmarks.push({ path, title: node.title, url: node.url as string });
      }
    }
  };
  walkSnap(ROOT, '');

  // ---- 当前侧 ----
  const currentFolderPaths = new Set(index.folderByPath.keys());
  const currentBookmarks = [...index.byId.values()].filter((n) => !n.isFolder);

  const ops: Op[] = [];
  const createdFolders = new Map<string, string>(); // path -> temp
  let mkCount = 0;
  let createCount = 0;

  const pathDepth = (p: string): number => p.split('/').length;

  const ensureFolder = (path: string): ParentRef | null => {
    if (!path) return { id: ROOT };
    if (currentFolderPaths.has(path)) return { path };
    const existing = createdFolders.get(path);
    if (existing) return { temp: existing };

    const cut = path.lastIndexOf('/');
    const parentPath = cut >= 0 ? path.slice(0, cut) : '';
    // 浏览器不允许在根容器 0 下新建文件夹：根层夹缺失时只能报错，不能编一份假计划
    if (parentPath === '') return null;
    const parent = ensureFolder(parentPath);
    if (!parent) return null;

    const temp = `mk_${++mkCount}`;
    ops.push({ op: 'mkdir', temp, parent, title: path.slice(cut + 1) });
    createdFolders.set(path, temp);
    return { temp };
  };

  // 1) 先把目标文件夹全部建出来（父在前）
  for (const path of [...targetFolderPaths].sort((a, b) => pathDepth(a) - pathDepth(b))) {
    ensureFolder(path);
  }

  // 2) 书签对齐
  const byUrl = new Map<string, Array<{ id: string; path: string; url: string; used: boolean }>>();
  for (const node of currentBookmarks) {
    const list = byUrl.get(node.url as string) ?? [];
    list.push({ id: node.id, path: node.path, url: node.url as string, used: false });
    byUrl.set(node.url as string, list);
  }

  let moved = 0;
  let created = 0;
  for (const target of snapshotBookmarks) {
    const candidates = byUrl.get(target.url) ?? [];
    const samePath = candidates.find((c) => !c.used && c.path === target.path);
    const candidate = samePath ?? candidates.find((c) => !c.used);

    if (candidate) {
      candidate.used = true;
      if (candidate.path !== target.path) {
        const parent = ensureFolder(target.path);
        if (!parent) return { ok: false, error: `无法解析目标文件夹："${target.path}"` };
        ops.push({ op: 'move', ids: [candidate.id], parent });
        moved++;
      }
    } else {
      const parent = ensureFolder(target.path);
      if (!parent) return { ok: false, error: `无法解析目标文件夹："${target.path}"` };
      ops.push({ op: 'create', temp: `cr_${++createCount}`, parent, title: target.title, url: target.url });
      created++;
    }
  }

  // 3) 多余的文件夹（只删最外层；根文件夹受保护，留着空壳）
  const extraFolderPaths = [...currentFolderPaths].filter((p) => p && !targetFolderPaths.has(p));
  const extraTop = extraFolderPaths.filter((p) => !extraFolderPaths.some((q) => q !== p && p.startsWith(`${q}/`)));
  const extraTopIds: Array<{ id: string; path: string; depth: number }> = [];
  for (const path of extraTop) {
    const id = index.folderByPath.get(path);
    if (!id) continue;
    const node = index.byId.get(id);
    if (!node || node.parentId === ROOT) continue; // 根文件夹不能删
    extraTopIds.push({ id, path, depth: pathDepth(path) });
  }
  const extraRootIds = new Set(extraTopIds.map((e) => e.id));

  // 4) 多余的书签（不在被整棵删除的夹里的才逐个删）
  let deleted = 0;
  for (const node of currentBookmarks) {
    const list = byUrl.get(node.url as string);
    const entry = list?.find((c) => c.id === node.id);
    if (entry?.used) continue;
    if (isInsideAny(node.path, extraTopIds.map((e) => e.path))) continue;
    ops.push({ op: 'delete', ids: [node.id] });
    deleted++;
  }

  // 5) 删多余文件夹（深→浅）
  for (const folder of extraTopIds.sort((a, b) => b.depth - a.depth)) {
    ops.push({ op: 'delete_folder', ids: [folder.id] });
  }

  const stats: RestoreStats = {
    foldersCreated: createdFolders.size,
    foldersDeleted: extraRootIds.size,
    moved,
    created,
    deleted,
  };

  if (ops.length > maxOps) {
    return {
      ok: false,
      error:
        `恢复这个快照需要 ${ops.length} 条操作，超过单计划上限 ${maxOps}。` +
        '请改用"导出 HTML → 重新导入"的灾备路径，或先把书签分批归位。',
    };
  }
  if (ops.length === 0) return { ok: true, ops: [], stats };
  return { ok: true, ops, stats };
}

function isInsideAny(path: string, folders: string[]): boolean {
  return folders.some((f) => path === f || path.startsWith(`${f}/`));
}

export type { SnapshotNode };
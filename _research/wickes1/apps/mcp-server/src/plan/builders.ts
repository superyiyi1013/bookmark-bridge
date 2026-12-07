/**
 * 高层意图 → 计划 op 数组。
 *
 * 这一层只做"把用户想干的事翻译成 op"，纯函数：只读 index，不读网络、不写盘。
 * 校验、落盘、执行、撤销全部交给现有的 plan 通道，所以三个破坏性工具
 * （删夹 / 合并 / 去重）从此和普通计划走同一条可撤销的路。
 *
 * 放在 builders 而不是 tools 里，是为了让"合并到底会做什么"能被单元测试
 * 直接断言 —— 不连浏览器也能验。
 */
import type { BookmarkIndex, NodeInfo } from './tree.js';
import { isDescendant } from './tree.js';
import type { Op } from './schema.js';

export type BuildResult = { ok: true; ops: Op[]; note: string } | { ok: false; error: string };

/** 根容器与三个根文件夹：不存在"删掉它"的合法语义 */
const PROTECTED_ROOT_IDS = new Set(['0', '1', '2']);

/** 防御性上限：防止一棵异常大的树把查询拖死（真实书签远达不到） */
const WALK_GUARD = 100_000;

/** nodeId 是否落在 ancestorId 子树内（含自身） */
function within(index: BookmarkIndex, nodeId: string, ancestorId: string): boolean {
  return nodeId === ancestorId || isDescendant(index, nodeId, ancestorId);
}

/** 文件夹的直接子节点，按浏览器里的位置升序 */
function childrenOf(index: BookmarkIndex, folderId: string): NodeInfo[] {
  const kids: NodeInfo[] = [];
  for (const node of index.byId.values()) {
    if (node.parentId === folderId) kids.push(node);
  }
  return kids.sort((a, b) => a.index - b.index || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** 子树内节点数（不含文件夹自身） */
function subtreeCount(index: BookmarkIndex, folderId: string): number {
  let count = 0;
  let guard = 0;
  for (const node of index.byId.values()) {
    if (++guard > WALK_GUARD) break;
    if (node.id !== folderId && within(index, node.id, folderId)) count++;
  }
  return count;
}

/** 去重时的排序键：先比所在文件夹路径，再比夹内位置，最后用 id 兜底保证确定性 */
function compareByPathIndex(a: NodeInfo, b: NodeInfo): number {
  if (a.path !== b.path) return a.path < b.path ? -1 : 1;
  if (a.index !== b.index) return a.index - b.index;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function label(node: NodeInfo | undefined, fallback: string): string {
  return node?.title || fallback;
}

// ---------------- 删除文件夹 ----------------

/**
 * 递归删一个文件夹。
 * 展开成一个 `delete_folder` op —— 它的逆操作会重建整棵子树，所以可撤销。
 */
export function buildDeleteFolderOps(index: BookmarkIndex, folderId: string): BuildResult {
  const id = (folderId ?? '').trim();
  if (!id) return { ok: false, error: 'folder id 不能为空' };
  if (PROTECTED_ROOT_IDS.has(id)) return { ok: false, error: `"${id}" 是根文件夹，不能删除` };

  const node = index.byId.get(id);
  if (!node) return { ok: false, error: `文件夹 "${id}" 不存在` };
  if (!node.isFolder) {
    return { ok: false, error: `"${label(node, id)}" 是书签不是文件夹；删书签请用 delete op` };
  }
  if (node.parentId === null) {
    return { ok: false, error: `"${label(node, id)}" 是根文件夹，不能删除` };
  }

  const items = subtreeCount(index, id);
  return {
    ok: true,
    ops: [{ op: 'delete_folder', ids: [id] }],
    note: `删除文件夹 "${label(node, id)}"（含 ${items} 项内容）`,
  };
}

// ---------------- 合并文件夹 ----------------

export interface MergeOptions {
  sourceId: string;
  targetId: string;
  /** 合并后删掉源文件夹（此时它已被移空） */
  deleteSource?: boolean;
  /** 目标子树里已有同 URL 的源子节点不搬，直接删 */
  deduplicate?: boolean;
}

/**
 * 把 source 的直接子节点搬进 target。
 *
 * 顺序固定为：先 move、再 delete 重复项、最后 delete_folder 源夹。
 * 这样任何一步失败，已搬走的内容都还在目标夹里，不会被半删的源夹困住
 * （与原先扩展内实现的顺序一致）。
 */
export function buildMergeOps(index: BookmarkIndex, opts: MergeOptions): BuildResult {
  const sourceId = (opts.sourceId ?? '').trim();
  const targetId = (opts.targetId ?? '').trim();
  if (!sourceId) return { ok: false, error: 'source_id 不能为空' };
  if (!targetId) return { ok: false, error: 'target_id 不能为空' };
  if (sourceId === targetId) return { ok: false, error: 'source_id 与 target_id 不能相同' };

  const source = index.byId.get(sourceId);
  if (!source) return { ok: false, error: `源文件夹 "${sourceId}" 不存在` };
  const target = index.byId.get(targetId);
  if (!target) return { ok: false, error: `目标文件夹 "${targetId}" 不存在` };
  if (!source.isFolder) return { ok: false, error: `源 "${label(source, sourceId)}" 是书签不是文件夹` };
  if (!target.isFolder) return { ok: false, error: `目标 "${label(target, targetId)}" 是书签不是文件夹` };

  // 目标在源子树内：搬进去等于把夹子搬进它自己，必须先拒
  if (isDescendant(index, targetId, sourceId)) {
    return {
      ok: false,
      error: `目标文件夹在源文件夹的子树内（${target.path || targetId}），合并会把它搬进自己`,
    };
  }

  // 目标子树里已有的 URL。排除源子树，否则源自己的书签会被当成"目标已有"
  const targetUrls = new Set<string>();
  if (opts.deduplicate) {
    for (const node of index.byId.values()) {
      if (!node.url) continue;
      if (!within(index, node.id, targetId)) continue;
      if (within(index, node.id, sourceId)) continue;
      targetUrls.add(node.url);
    }
  }

  const moving: string[] = [];
  const duplicates: string[] = [];
  for (const child of childrenOf(index, sourceId)) {
    if (opts.deduplicate && child.url && targetUrls.has(child.url)) duplicates.push(child.id);
    else moving.push(child.id);
  }

  const ops: Op[] = [];
  if (moving.length > 0) ops.push({ op: 'move', ids: moving, parent: { id: targetId } });
  if (duplicates.length > 0) ops.push({ op: 'delete', ids: duplicates });
  if (opts.deleteSource) ops.push({ op: 'delete_folder', ids: [sourceId] });

  const parts = [`移动 ${moving.length} 项`];
  if (duplicates.length > 0) parts.push(`去掉重复 ${duplicates.length} 项`);
  if (opts.deleteSource) parts.push('删除源文件夹');

  return {
    ok: true,
    ops,
    note: `合并 "${source.path || label(source, sourceId)}" → "${target.path || label(target, targetId)}"：${parts.join('，')}`,
  };
}

// ---------------- 同 URL 去重 ----------------

export interface DedupeOptions {
  folderId?: string;
  /** 明确的全库作用域。必须显式给出，避免漏传 folder_id 时误对全库动手 */
  scope?: 'global';
  keep?: 'first' | 'last';
}

/**
 * 在指定范围内按 URL 分组，每组只留一条。
 *
 * 作用域必须显式：给 folder_id，或者 scope:'global'。两者都没有直接报错
 * （对齐原实现，防止一句"去重"就把整个书签库洗一遍）。
 */
export function buildDedupeOps(index: BookmarkIndex, opts: DedupeOptions): BuildResult {
  const folderId = (opts.folderId ?? '').trim();
  if (!folderId && opts.scope !== 'global') {
    return { ok: false, error: '必须给出 folder_id 或 scope:"global"（不指定作用域时拒绝对全库去重）' };
  }

  let scopeLabel = '全库';
  if (folderId) {
    const folder = index.byId.get(folderId);
    if (!folder) return { ok: false, error: `文件夹 "${folderId}" 不存在` };
    if (!folder.isFolder) return { ok: false, error: `"${label(folder, folderId)}" 是书签不是文件夹` };
    scopeLabel = folder.path || label(folder, folderId);
  }

  const keep: 'first' | 'last' = opts.keep === 'last' ? 'last' : 'first';

  const groups = new Map<string, NodeInfo[]>();
  for (const node of index.byId.values()) {
    if (!node.url) continue;
    if (folderId && !within(index, node.id, folderId)) continue;
    const bucket = groups.get(node.url);
    if (bucket) bucket.push(node);
    else groups.set(node.url, [node]);
  }

  const removed: string[] = [];
  let dupGroups = 0;
  for (const nodes of groups.values()) {
    if (nodes.length < 2) continue;
    dupGroups++;
    const sorted = [...nodes].sort(compareByPathIndex);
    const kept = keep === 'last' ? sorted[sorted.length - 1] : sorted[0];
    for (const node of sorted) {
      if (node.id !== kept.id) removed.push(node.id);
    }
  }

  return {
    ok: true,
    ops: removed.length > 0 ? [{ op: 'delete', ids: removed }] : [],
    note:
      removed.length > 0
        ? `去重（${scopeLabel}，keep=${keep}）：${dupGroups} 组重复，删除 ${removed.length} 条`
        : `去重（${scopeLabel}，keep=${keep}）：没有重复项`,
  };
}
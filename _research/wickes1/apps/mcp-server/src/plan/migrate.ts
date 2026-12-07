/**
 * 体系迁移 —— 新体系落盘后，把存量书签搬进去。
 *
 * 分工（重要）：
 *  - **分类**由扩展侧的规则引擎判定（它手里有规则和体系），这一步在浏览器/扩展完成；
 *  - **搬动**由这里生成计划（mkdir + move），走同一条 计划 → 应用 → 撤销 通道。
 *
 * 迁移只做三件事，不做第四件：
 *  1. 已在体系内的书签不动；
 *  2. 规则能判定的，移进规则给出的路径（目标必须在新的顶层分类之下）；
 *  3. 判不了的，统一收进 catch_all（默认「其他」）。
 * 它**不删除**旧文件夹，也不猜内容——旧夹空了就空着，删不删由用户/agent 另行决定。
 */
import type { Op, ParentRef } from './schema.js';
import { MAX_OPS } from './schema.js';
import type { BookmarkIndex } from './tree.js';
import { taxonomyTop } from './tree.js';

export interface MigrationInput {
  /** 新体系的顶层分类名 */
  topLevels: string[];
  /** 规则判定命中的书签：id -> 目标路径（如 "开发/代码托管"） */
  matched: Array<{ id: string; to: string }>;
  /** 规则判不了的书签 id */
  unmatched: string[];
  /** 兜底分类名（必须是顶层之一） */
  catchAll: string;
  /** 顶层分类挂在哪个根文件夹下（书签栏的 id）；根容器 0 不能作为 parent */
  rootId: string;
}

export interface MigrationStats {
  movedToRule: number;
  movedToCatchAll: number;
  alreadyInside: number;
  skipped: number;
  foldersCreated: number;
}

export type MigrationPlan =
  | { ok: true; ops: Op[]; stats: MigrationStats }
  | { ok: false; error: string };

export function buildMigrationOps(index: BookmarkIndex, input: MigrationInput, maxOps = MAX_OPS): MigrationPlan {
  const topLevels = new Set(input.topLevels);
  if (!topLevels.has(input.catchAll)) {
    return { ok: false, error: `兜底分类 "${input.catchAll}" 不在新体系的顶层里（顶层：${input.topLevels.join('、')}）` };
  }

  const ops: Op[] = [];
  const createdFolders = new Map<string, string>();
  let mkCount = 0;

  const ensureFolder = (path: string): ParentRef | null => {
    if (!path) return { id: input.rootId };
    if (index.folderByPath.has(path)) return { path };
    const existing = createdFolders.get(path);
    if (existing) return { temp: existing };

    const cut = path.lastIndexOf('/');
    const parentPath = cut >= 0 ? path.slice(0, cut) : '';
    const parent = ensureFolder(parentPath);
    if (!parent) return null;

    const temp = `mg_${++mkCount}`;
    ops.push({ op: 'mkdir', temp, parent, title: path.slice(cut + 1) });
    createdFolders.set(path, temp);
    return { temp };
  };

  const insideTopLevel = (path: string): boolean => topLevels.has(taxonomyTop(path));

  const stats: MigrationStats = {
    movedToRule: 0,
    movedToCatchAll: 0,
    alreadyInside: 0,
    skipped: 0,
    foldersCreated: 0,
  };

  const seen = new Set<string>();
  const moveOne = (id: string, targetPath: string, kind: 'rule' | 'catch'): void => {
    if (seen.has(id)) return;
    seen.add(id);
    const node = index.byId.get(id);
    if (!node || node.isFolder || !node.url) {
      stats.skipped++;
      return;
    }
    if (insideTopLevel(node.path)) {
      stats.alreadyInside++;
      return;
    }
    const parent = ensureFolder(targetPath);
    if (!parent) {
      stats.skipped++;
      return;
    }
    ops.push({ op: 'move', ids: [id], parent });
    if (kind === 'rule') stats.movedToRule++;
    else stats.movedToCatchAll++;
  };

  for (const item of input.matched) {
    const first = item.to.split('/')[0] ?? '';
    if (!topLevels.has(first)) {
      stats.skipped++; // 规则目标不在新体系下：不硬塞，交给兜底
      continue;
    }
    moveOne(item.id, item.to, 'rule');
  }
  for (const id of input.unmatched) moveOne(id, input.catchAll, 'catch');

  stats.foldersCreated = createdFolders.size;

  if (ops.length > maxOps) {
    return {
      ok: false,
      error: `这次迁移需要 ${ops.length} 条操作，超过单计划上限 ${maxOps}。请传入更小的 limit 分批迁移。`,
    };
  }
  return { ok: true, ops, stats };
}
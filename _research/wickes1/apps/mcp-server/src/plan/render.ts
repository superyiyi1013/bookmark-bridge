/**
 * 把计划渲染成可读的变更行 —— agent 读得懂，人也能一眼看懂"这条要挪到哪"。
 */
import type { Op, PlanInput, PlanRow } from './schema.js';
import type { BookmarkIndex } from './tree.js';
import { resolveParent, isDescendant } from './tree.js';

export function planToRows(plan: PlanInput, index: BookmarkIndex, limit = 500): { rows: PlanRow[]; truncated: boolean } {
  const rows: PlanRow[] = [];
  const pendingFolders = new Map<string, string>();

  const parentLabel = (ref: { id?: string; path?: string; temp?: string }): string => {
    if (ref.temp !== undefined) return pendingFolders.get(ref.temp) ?? `<新建夹 ${ref.temp}>`;
    if (ref.path !== undefined) return ref.path;
    return index.byId.get(ref.id ?? '')?.path ?? ref.id ?? '?';
  };

  for (const op of plan.ops) {
    if (rows.length >= limit) return { rows, truncated: true };

    switch (op.op) {
      case 'mkdir': {
        const path = `${parentLabel(op.parent)}/${op.title}`;
        pendingFolders.set(op.temp, path);
        rows.push({ kind: 'mkdir', title: op.title, to: path });
        break;
      }
      case 'create': {
        rows.push({ kind: 'create', title: op.title, to: parentLabel(op.parent), detail: op.url });
        break;
      }
      case 'move': {
        for (const id of op.ids) {
          if (rows.length >= limit) return { rows, truncated: true };
          const node = index.byId.get(id);
          rows.push({
            kind: 'move',
            id,
            title: node?.title ?? id,
            from: node?.path,
            to: parentLabel(op.parent),
          });
        }
        break;
      }
      case 'update': {
        const node = index.byId.get(op.id);
        const changes: string[] = [];
        if (op.title !== undefined) changes.push(`标题 → "${op.title}"`);
        if (op.url !== undefined) changes.push(`URL → ${op.url}`);
        rows.push({ kind: 'update', id: op.id, title: node?.title ?? op.id, detail: changes.join('；') });
        break;
      }
      case 'delete': {
        for (const id of op.ids) {
          if (rows.length >= limit) return { rows, truncated: true };
          const node = index.byId.get(id);
          rows.push({ kind: 'delete', id, title: node?.title ?? id, from: node?.path, detail: node?.url });
        }
        break;
      }
      case 'delete_folder': {
        for (const id of op.ids) {
          if (rows.length >= limit) return { rows, truncated: true };
          const node = index.byId.get(id);
          let descendants = 0;
          for (const other of index.byId.values()) {
            if (other.id !== id && isDescendant(index, other.id, id)) descendants++;
          }
          rows.push({
            kind: 'delete_folder',
            id,
            title: node?.title ?? id,
            from: node?.path,
            detail: `连同 ${descendants} 项内容（可撤销）`,
          });
        }
        break;
      }
      case 'tag': {
        for (const id of op.ids) {
          if (rows.length >= limit) return { rows, truncated: true };
          const node = index.byId.get(id);
          const delta = [...(op.add ?? []).map((t) => `+${t}`), ...(op.remove ?? []).map((t) => `-${t}`)].join(' ');
          rows.push({ kind: 'tag', id, title: node?.title ?? id, detail: delta });
        }
        break;
      }
    }
  }

  return { rows, truncated: false };
}

/** 命中率统计：能解析到父级的 op 占比，用于给出"这计划大概能跑通"的直觉 */
export function resolvability(plan: PlanInput, index: BookmarkIndex): { resolvable: number; total: number } {
  let resolvable = 0;
  let total = 0;
  const created = new Map<string, string>();
  for (const op of plan.ops) {
    if (op.op === 'update' || op.op === 'delete' || op.op === 'delete_folder') continue;
    total++;
    if (op.op === 'mkdir' || op.op === 'create') {
      const res = resolveParent(op.parent, index, created);
      if (res.ok) resolvable++;
      created.set(op.temp, '__pending__');
    } else if (op.op === 'move') {
      if (resolveParent(op.parent, index, created).ok) resolvable++;
    }
  }
  return { resolvable, total };
}

export type { Op };
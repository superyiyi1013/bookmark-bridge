/**
 * 反向操作 —— 撤销的全部逻辑。
 *
 * 为什么不用"快照回滚"：重放快照会把所有节点重建一遍，id 全变，
 * 任何按 id 记录的东西（标签、外部引用）都会断掉。
 * 反向 op 只改动真正被改过的那几个节点，其余保持原样。
 *
 * 为什么要"模拟"而不是直接读执行前的树：
 * 删除文件夹的逆操作要重建"被删那一刻"的子树。如果计划是「先把子节点移出去，
 * 再删掉空夹」，用执行前的树去重建，会把已经移走的子节点**再建一份**在旧位置，
 * 撤销完就多了东西。所以这里按顺序维护一棵可变模型，每条 op 都作用在模型上，
 * 逆操作也从模型的当前状态取。
 */
import type { Op, PlanInput } from './schema.js';
import type { BookmarkIndex } from './tree.js';
import { normalizePath } from './tree.js';
import { normalizeUrl } from './url.js';

/** 模拟用的一棵树：只保留算逆操作需要的字段 */
interface ModelNode {
  id: string;
  parentId: string | null;
  index: number;
  title: string;
  url?: string;
  isFolder: boolean;
}

type ParentRef = { id?: string; path?: string; temp?: string };

export function computeInverse(
  index: BookmarkIndex,
  plan: PlanInput,
  created: Map<string, string>,
  tagsAtStart?: Map<string, string[]>,
): { ok: true; inverse: Op[] } | { ok: false; error: string } {
  const nodes = new Map<string, ModelNode>();
  for (const n of index.byId.values()) {
    nodes.set(n.id, {
      id: n.id,
      parentId: n.parentId,
      index: n.index,
      title: n.title,
      url: n.url,
      isFolder: n.isFolder,
    });
  }

  /** 计划里 temp -> 真实 id（只在本次执行中出现过的新节点） */
  const tempToId = new Map<string, string>();
  const inverse: Op[] = [];
  /**
   * 被删掉的节点 id -> 重建它用的 temp。
   *
   * 用于修正"先 move 出去、后删掉旧夹"这类计划：move 的反向 op 指向旧夹 id，
   * 而撤销时那个 id 已经不存在了（会被重建出一个新 id）。所有指向旧 id 的
   * parent 引用都要改写成重建用的 temp，否则撤销会失败在 "parent id 不存在"。
   */
  const rebuiltFrom = new Map<string, string>();
  /** 本计划里新建出来的节点：删掉它们时不需要"重建"，因为它们原本就不存在 */
  const createdInPlan = new Set<string>();
  let synthetic = 0;

  const fail = (error: string) => ({ ok: false as const, error });

  const childrenOf = (parentId: string): ModelNode[] =>
    [...nodes.values()].filter((n) => n.parentId === parentId).sort((a, b) => a.index - b.index);

  const appendIndex = (parentId: string): number => childrenOf(parentId).length;

  /** 解析 parent 引用。path 用执行前的索引解析（与校验阶段保持一致）。 */
  const resolveRef = (ref: ParentRef): string | null => {
    if (ref.temp !== undefined) return tempToId.get(ref.temp) ?? null;
    if (ref.id !== undefined) return nodes.has(ref.id) ? ref.id : null;
    return index.folderByPath.get(normalizePath(ref.path ?? '')) ?? null;
  };

  for (const op of plan.ops) {
    switch (op.op) {
      case 'mkdir': {
        const realId = created.get(op.temp);
        if (!realId) return fail(`无法撤销：临时节点 temp:"${op.temp}" 没有拿到真实 id`);
        inverse.push({ op: 'delete', ids: [realId] });
        createdInPlan.add(realId);

        const parentId = resolveRef(op.parent);
        if (parentId !== null) {
          nodes.set(realId, {
            id: realId,
            parentId,
            index: op.index ?? appendIndex(parentId),
            title: op.title,
            isFolder: true,
          });
          tempToId.set(op.temp, realId);
        }
        break;
      }

      case 'create': {
        const realId = created.get(op.temp);
        if (!realId) return fail(`无法撤销：临时节点 temp:"${op.temp}" 没有拿到真实 id`);
        inverse.push({ op: 'delete', ids: [realId] });
        createdInPlan.add(realId);

        const parentId = resolveRef(op.parent);
        if (parentId !== null) {
          nodes.set(realId, {
            id: realId,
            parentId,
            index: op.index ?? appendIndex(parentId),
            title: op.title,
            url: op.url,
            isFolder: false,
          });
          tempToId.set(op.temp, realId);
        }
        break;
      }

      case 'move': {
        const parentId = resolveRef(op.parent);
        if (parentId === null) return fail('无法撤销：move 的目标父级解析失败');

        // 先按模型当前状态记录每个节点的原父级与位置
        for (const id of op.ids) {
          const node = nodes.get(id);
          if (!node || node.parentId === null) {
            return fail(`无法撤销：节点 "${id}" 执行前不存在或为根`);
          }
          inverse.push({ op: 'move', ids: [id], parent: { id: node.parentId }, index: node.index });
        }
        // 再改模型
        for (const id of op.ids) {
          const node = nodes.get(id);
          if (!node) continue;
          node.parentId = parentId;
          node.index = op.index !== undefined ? op.index : appendIndex(parentId);
        }
        break;
      }

      case 'update': {
        const node = nodes.get(op.id);
        if (!node) return fail(`无法撤销：节点 "${op.id}" 执行前不存在`);

        const restore: Op = { op: 'update', id: op.id };
        if (op.title !== undefined) restore.title = node.title;
        if (op.url !== undefined && node.url !== undefined) restore.url = node.url;
        if (restore.title === undefined && restore.url === undefined) {
          return fail(`无法撤销：节点 "${op.id}" 没有可还原的字段`);
        }
        inverse.push(restore);

        if (op.title !== undefined) node.title = op.title;
        if (op.url !== undefined) node.url = op.url;
        break;
      }

      case 'delete': {
        for (const id of op.ids) {
          const node = nodes.get(id);
          if (!node || node.parentId === null) return fail(`无法撤销：节点 "${id}" 执行前不存在或为根`);
          if (node.isFolder) {
            return fail(`无法撤销：节点 "${id}" 是文件夹，删除文件夹请用 delete_folder`);
          }
          // 本计划里新建、又删掉的：原本就不存在，撤销时不该重建
          if (!createdInPlan.has(id)) {
            inverse.push({
              op: 'create',
              temp: `undo_${synthetic++}`,
              parent: { id: node.parentId },
              title: node.title,
              url: node.url ?? '',
              index: node.index,
            });
          }
          nodes.delete(id);
        }
        break;
      }

      case 'delete_folder': {
        for (const id of op.ids) {
          const root = nodes.get(id);
          if (!root || root.parentId === null) return fail(`无法撤销：文件夹 "${id}" 执行前不存在或为根`);
          if (!root.isFolder) return fail(`无法撤销：节点 "${id}" 不是文件夹`);

          // 从"此刻的模型"取前序序列：之前已经移走的子节点不会在这里被重复重建
          const ordered: ModelNode[] = [];
          const walk = (nodeId: string) => {
            const node = nodes.get(nodeId);
            if (!node) return;
            ordered.push(node);
            for (const child of childrenOf(nodeId)) walk(child.id);
          };
          walk(id);

          const rebuild: Op[] = [];
          const tempOf = new Map<string, string>();
          // 本计划里新建出来的夹，原本不存在：不重建（它下面的存量节点由各自的 move 逆操作负责）
          if (!createdInPlan.has(id)) {
            for (const node of ordered) {
              const temp = `undo_${synthetic++}`;
              tempOf.set(node.id, temp);
              const parentRef: { id: string } | { temp: string } =
                node.id === id ? { id: root.parentId } : { temp: tempOf.get(node.parentId as string) as string };
              if (node.isFolder) {
                rebuild.push({ op: 'mkdir', temp, parent: parentRef, title: node.title, index: node.index });
              } else {
                rebuild.push({
                  op: 'create',
                  temp,
                  parent: parentRef,
                  title: node.title,
                  url: node.url ?? '',
                  index: node.index,
                });
              }
            }
          }
          // 外层会整体 reverse，这里先倒序推入，才能保证重建时"父先于子"
          for (const rebuildOp of [...rebuild].reverse()) inverse.push(rebuildOp);
          for (const node of ordered) {
            if (tempOf.has(node.id)) rebuiltFrom.set(node.id, tempOf.get(node.id) as string);
            nodes.delete(node.id);
          }
        }
        break;
      }

      case 'tag': {
        for (const id of op.ids) {
          const node = nodes.get(id);
          if (!node?.url) return fail(`无法撤销：节点 "${id}" 没有 URL`);
          const url = normalizeUrl(node.url);
          const current = tagsAtStart?.get(url) ?? [];
          const added = (op.add ?? []).filter((t) => !current.includes(t));
          const removed = (op.remove ?? []).filter((t) => current.includes(t));
          if (added.length === 0 && removed.length === 0) continue; // 这一条本来就没变
          inverse.push({ op: 'tag', ids: [id], add: removed, remove: added });
          const next = [...current.filter((t) => !removed.includes(t)), ...added];
          tagsAtStart?.set(url, [...new Set(next)]);
        }
        break;
      }
    }
  }

  // 把指向"已被删除、撤销时会重建"的节点的 parent 引用改写成 temp 引用
  if (rebuiltFrom.size > 0) {
    for (const op of inverse) {
      if (op.op !== 'mkdir' && op.op !== 'create' && op.op !== 'move') continue;
      const parent = op.parent;
      if ('id' in parent && rebuiltFrom.has(parent.id)) {
        op.parent = { temp: rebuiltFrom.get(parent.id) as string };
      }
    }
  }

  return { ok: true, inverse: inverse.reverse() };
}

/**
 * 撤销执行前的排序修复。
 *
 * 问题：反向 move 记的是节点**原来的 index**。一个夹里搬走多条后，夹子长度
 * 先变短；若按原顺序回放，可能出现"要插到 index 24，但夹里只剩 18 条"——
 * 浏览器直接报 `Index out of bounds`，整次撤销失败并留下半撤销状态
 * （2026-12-03 侧边栏一键整理的真实事故）。
 *
 * 修法按依赖分三段：
 *   ① 先补结构（mkdir / create）——反向 move 可能指向重建出来的夹（temp 引用）
 *   ② 再回放 move，按「同一目标父级、index 升序」排——数学上保证每步都插得进去
 *   ③ 最后做删除/更新/标签——它们不影响"还要插入多少条"
 */
export function repairInverseOrder(ops: Op[]): Op[] {
  const structural: Op[] = [];
  const moves: Array<Extract<Op, { op: 'move' }>> = [];
  const rest: Op[] = [];

  for (const op of ops) {
    if (op.op === 'mkdir' || op.op === 'create') structural.push(op);
    else if (op.op === 'move') moves.push(op);
    else rest.push(op);
  }

  const parentKey = (op: Extract<Op, { op: 'move' }>): string => JSON.stringify(op.parent ?? {});
  const indexOf = (op: Extract<Op, { op: 'move' }>): number =>
    typeof op.index === 'number' ? op.index : Number.MAX_SAFE_INTEGER;

  moves.sort((a, b) => {
    const pa = parentKey(a);
    const pb = parentKey(b);
    if (pa !== pb) return pa < pb ? -1 : 1;
    return indexOf(a) - indexOf(b);
  });

  return [...structural, ...moves, ...rest];
}

/** 给人看的一句话摘要 */
export function summarize(plan: PlanInput): string {
  const counts = new Map<string, number>();
  for (const op of plan.ops) {
    const key =
      op.op === 'move' ? `move×${op.ids.length}`
        : op.op === 'delete' ? `delete×${op.ids.length}`
          : op.op === 'delete_folder' ? `delete_folder×${op.ids.length}`
            : op.op;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()].map(([k, v]) => `${k}${v > 1 ? `(${v})` : ''}`).join(', ');
}
/**
 * 执行器 —— 把计划（或反向计划）逐条落到浏览器上。
 *
 * 依赖注入的 call，是为了避免和 stdio-proxy 互相 import 成环。
 * 关键点：执行过程中同步记录 performed（真正生效的原子操作）。
 * 一旦某一 op 失败，上层可以用 performed 精确回滚"已经落下去的那部分"，
 * 而不会误伤没执行的、也不会漏掉执行到一半的。
 */
import type { ToolCallResponse } from '../types.js';
import type { Op, PlanInput } from './schema.js';
import type { BookmarkIndex } from './tree.js';
import { resolveParent } from './tree.js';

export type CallTool = (name: string, args: Record<string, unknown>) => Promise<ToolCallResponse>;

/**
 * 标签是 bridge 侧的状态（浏览器没有标签），所以执行器需要一条本地通道把它落下去。
 * 不放进 CallTool：那条通道通向浏览器，标签不该绕道扩展。
 */
export interface TagOps {
  apply(add: Map<string, string[]>, remove: Map<string, string[]>): void;
}

export interface OpOutcome {
  opIndex: number;
  op: string;
  ok: boolean;
  detail?: string;
}

export interface ExecuteOutcome {
  ok: boolean;
  /** temp -> 真实 id */
  created: Map<string, string>;
  outcomes: OpOutcome[];
  /** 真正生效的原子操作（move/delete 按 id 拆开），用于精确回滚 */
  performed: Op[];
  failedAt?: { opIndex: number; op: string; error: string };
}

function shortError(res: ToolCallResponse): string {
  const code = res.code ? ` [${res.code}]` : '';
  return `${res.error ?? '未知错误'}${code}`;
}

function nodeIdOf(data: unknown): string | null {
  if (data && typeof data === 'object' && 'id' in data) {
    const id = (data as { id?: unknown }).id;
    if (typeof id === 'string' && id) return id;
  }
  return null;
}

export async function executeOps(
  ops: Op[],
  index: BookmarkIndex,
  call: CallTool,
  tags?: TagOps,
): Promise<ExecuteOutcome> {
  const created = new Map<string, string>();
  const outcomes: OpOutcome[] = [];
  const performed: Op[] = [];

  const resolve = (ref: { id?: string; path?: string; temp?: string }): string => {
    const res = resolveParent(ref, index, created);
    if (!res.ok) throw new Error(res.error);
    return res.id;
  };

  for (let opIndex = 0; opIndex < ops.length; opIndex++) {
    const op = ops[opIndex];

    try {
      switch (op.op) {
        case 'mkdir': {
          const parentId = resolve(op.parent);
          const res = await call('bookmark_create', {
            parent_id: parentId,
            title: op.title,
            ...(op.index !== undefined ? { index: op.index } : {}),
          });
          if (res.status === 'error') throw new Error(shortError(res));
          const id = nodeIdOf(res.data);
          if (!id) throw new Error('创建文件夹后没有拿到 id');
          created.set(op.temp, id);
          performed.push(op);
          outcomes.push({ opIndex, op: 'mkdir', ok: true, detail: `${op.title} -> ${id}` });
          break;
        }

        case 'create': {
          const parentId = resolve(op.parent);
          const res = await call('bookmark_create', {
            parent_id: parentId,
            title: op.title,
            url: op.url,
            ...(op.index !== undefined ? { index: op.index } : {}),
          });
          if (res.status === 'error') throw new Error(shortError(res));
          const id = nodeIdOf(res.data);
          if (!id) throw new Error('创建书签后没有拿到 id');
          created.set(op.temp, id);
          performed.push(op);
          outcomes.push({ opIndex, op: 'create', ok: true, detail: `${op.title} -> ${id}` });
          break;
        }

        case 'move': {
          const parentId = resolve(op.parent);
          let moved = 0;
          for (const id of op.ids) {
            const res = await call('bookmark_move', {
              id,
              parent_id: parentId,
              ...(op.index !== undefined ? { index: op.index } : {}),
            });
            if (res.status === 'error') {
              throw new Error(`移动 ${id} 失败：${shortError(res)}（该 move 已成功 ${moved}/${op.ids.length}）`);
            }
            moved++;
            // 按 id 拆开记录，回滚时才能只回退真正移动过的那些
            performed.push({ op: 'move', ids: [id], parent: op.parent, ...(op.index !== undefined ? { index: op.index } : {}) });
          }
          outcomes.push({ opIndex, op: 'move', ok: true, detail: `${op.ids.length} 条 -> ${parentId}` });
          break;
        }

        case 'update': {
          const res = await call('bookmark_update', {
            id: op.id,
            ...(op.title !== undefined ? { title: op.title } : {}),
            ...(op.url !== undefined ? { url: op.url } : {}),
          });
          if (res.status === 'error') throw new Error(shortError(res));
          performed.push(op);
          outcomes.push({ opIndex, op: 'update', ok: true, detail: op.id });
          break;
        }

        case 'delete': {
          let deleted = 0;
          for (const id of op.ids) {
            const res = await call('bookmark_delete', { id });
            if (res.status === 'error') {
              throw new Error(`删除 ${id} 失败：${shortError(res)}（该 delete 已成功 ${deleted}/${op.ids.length}）`);
            }
            deleted++;
            performed.push({ op: 'delete', ids: [id] });
          }
          outcomes.push({ opIndex, op: 'delete', ok: true, detail: `${op.ids.length} 条` });
          break;
        }

        case 'delete_folder': {
          let deleted = 0;
          for (const id of op.ids) {
            // 扩展侧的原语是 bookmark_delete_folder（removeTree），只在计划执行器内部使用。
            const res = await call('bookmark_delete_folder', { id, confirm: true });
            if (res.status === 'error') {
              throw new Error(`删除文件夹 ${id} 失败：${shortError(res)}（已成功 ${deleted}/${op.ids.length}）`);
            }
            deleted++;
            performed.push({ op: 'delete_folder', ids: [id] });
          }
          outcomes.push({ opIndex, op: 'delete_folder', ok: true, detail: `${op.ids.length} 个夹` });
          break;
        }

        case 'tag': {
          if (!tags) throw new Error('当前后端不支持标签操作');
          const add = new Map<string, string[]>();
          const remove = new Map<string, string[]>();
          for (const id of op.ids) {
            const node = index.byId.get(id);
            if (!node?.url) throw new Error(`节点 "${id}" 没有 URL，无法挂标签`);
            if (op.add?.length) add.set(node.url, op.add);
            if (op.remove?.length) remove.set(node.url, op.remove);
          }
          tags.apply(add, remove);
          performed.push(op);
          outcomes.push({ opIndex, op: 'tag', ok: true, detail: `${op.ids.length} 条书签` });
          break;
        }
      }
    } catch (err) {
      return {
        ok: false,
        created,
        outcomes,
        performed,
        failedAt: { opIndex, op: op.op, error: (err as Error).message },
      };
    }
  }

  return { ok: true, created, outcomes, performed };
}

/** 取全量树（depth:0 = 不限层）并归一化 */
export async function fetchTree(call: CallTool): Promise<unknown[]> {
  const res = await call('bookmark_get_tree', { depth: 0 });
  if (res.status === 'error') throw new Error(shortError(res));
  const data = res.data as unknown;
  if (Array.isArray(data)) return data;
  if (data && typeof data === 'object' && Array.isArray((data as { tree?: unknown[] }).tree)) {
    return (data as { tree: unknown[] }).tree;
  }
  throw new Error('bookmark_get_tree 返回了无法识别的结构');
}

export type { PlanInput };
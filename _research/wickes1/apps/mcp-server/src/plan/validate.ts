/**
 * 计划校验 —— 在**任何变更发生之前**把整份计划验一遍。
 * 只要有任一 op 不合法，整批拒绝，书签零变化。
 */
import type { Op, PlanInput } from './schema.js';
import type { BookmarkIndex } from './tree.js';
import { isDescendant, resolveParent } from './tree.js';

/**
 * 根容器**不能**写死成 0/1/2：这个变量的真实教训——某 profile 里「其他收藏夹」
 * 的 id 是 259，而恰好有一个书签的 id 是 2，于是那条书签被当成根文件夹拒绝移动。
 * 根文件夹的真实判据是「没有 parentId」（见 tree.ts 的 roots），这里只额外保护 '0'。
 */
const ROOT_CONTAINER_ID = '0';

export interface ValidationIssue {
  opIndex: number;
  op: string;
  message: string;
  candidates?: Array<{ path: string; id: string }>;
}

export type ValidationResult =
  | { ok: true }
  | { ok: false; errors: ValidationIssue[]; summary: string };

export function validatePlan(plan: PlanInput, index: BookmarkIndex): ValidationResult {
  const errors: ValidationIssue[] = [];
  const createdTemps = new Map<string, string>();
  /** 真实根文件夹 id（从树上取，不猜） */
  const protectedRoots = new Set<string>([ROOT_CONTAINER_ID, ...index.roots]);

  const push = (opIndex: number, op: string, message: string, candidates?: Array<{ path: string; id: string }>) => {
    errors.push({ opIndex, op, message, ...(candidates ? { candidates } : {}) });
  };

  /** 校验 parent 引用：真实 id / 路径必须已存在，temp 必须在本计划里更早创建 */
  const checkParent = (opIndex: number, op: string, ref: { id?: string; path?: string; temp?: string }) => {
    if (ref.temp !== undefined) {
      if (!createdTemps.has(ref.temp)) {
        push(opIndex, op, `parent temp:"${ref.temp}" 必须在同一计划中更早以 mkdir/create 定义`);
      }
      return;
    }
    if (ref.id !== undefined) {
      const node = index.byId.get(ref.id);
      if (!node) push(opIndex, op, `parent id "${ref.id}" 不存在`);
      else if (!node.isFolder) push(opIndex, op, `parent id "${ref.id}" 是书签，不能作为父级`);
      return;
    }
    const res = resolveParent(ref, index, createdTemps);
    if (!res.ok) push(opIndex, op, res.error, res.ok === false ? res.candidates : undefined);
  };

  plan.ops.forEach((op, opIndex) => {
    switch (op.op) {
      case 'mkdir':
      case 'create': {
        if (createdTemps.has(op.temp)) {
          push(opIndex, op.op, `temp:"${op.temp}" 重复定义`);
        }
        checkParent(opIndex, op.op, op.parent);
        // 登记为已创建，供后续 op 的 temp 引用通过校验
        if (!createdTemps.has(op.temp)) createdTemps.set(op.temp, `__temp__${op.temp}`);
        break;
      }

      case 'move': {
        const seen = new Set<string>();
        for (const id of op.ids) {
          if (seen.has(id)) {
            push(opIndex, 'move', `id "${id}" 在同一个 move 中重复出现`);
            continue;
          }
          seen.add(id);
          const node = index.byId.get(id);
          if (!node) {
            push(opIndex, 'move', `id "${id}" 不存在`);
            continue;
          }
          if (protectedRoots.has(id) || node.parentId === null) {
            push(opIndex, 'move', `"${node.title || id}" 是根文件夹，不能移动`);
            continue;
          }
          const parentIdRef = 'id' in op.parent ? op.parent.id : undefined;
          if (parentIdRef !== undefined) {
            const target = index.byId.get(parentIdRef);
            if (target && target.isFolder && (target.id === id || isDescendant(index, target.id, id))) {
              push(opIndex, 'move', `不能把文件夹 "${node.title}" 移进它自己或它的子孙`);
            }
          }
        }
        checkParent(opIndex, 'move', op.parent);
        break;
      }

      case 'update': {
        const node = index.byId.get(op.id);
        if (!node) {
          push(opIndex, 'update', `id "${op.id}" 不存在`);
          break;
        }
        if (protectedRoots.has(op.id) || node.parentId === null) {
          push(opIndex, 'update', `"${node.title || op.id}" 是根文件夹，不能改写`);
        }
        if (op.title === undefined && op.url === undefined) {
          push(opIndex, 'update', 'update 至少要给出 title 或 url');
        }
        if (op.url !== undefined && node.isFolder) {
          push(opIndex, 'update', `"${node.title}" 是文件夹，没有 url 可改`);
        }
        break;
      }

      case 'delete': {
        const seen = new Set<string>();
        for (const id of op.ids) {
          if (seen.has(id)) {
            push(opIndex, 'delete', `id "${id}" 在同一个 delete 中重复出现`);
            continue;
          }
          seen.add(id);
          const node = index.byId.get(id);
          if (!node) {
            push(opIndex, 'delete', `id "${id}" 不存在`);
            continue;
          }
          if (protectedRoots.has(id) || node.parentId === null) {
            push(opIndex, 'delete', `"${node.title || id}" 是根文件夹，不能删除`);
          }
          if (node.isFolder) {
            push(opIndex, 'delete', `"${node.title}" 是文件夹：删除文件夹请用 delete_folder op（这样撤销才能重建子树）`);
          }
        }
        break;
      }

      case 'delete_folder': {
        const seen = new Set<string>();
        for (const id of op.ids) {
          if (seen.has(id)) {
            push(opIndex, 'delete_folder', `id "${id}" 在同一个 delete_folder 中重复出现`);
            continue;
          }
          seen.add(id);
          const node = index.byId.get(id);
          if (!node) {
            push(opIndex, 'delete_folder', `id "${id}" 不存在`);
            continue;
          }
          if (protectedRoots.has(id) || node.parentId === null) {
            push(opIndex, 'delete_folder', `"${node.title || id}" 是根文件夹，不能删除`);
            continue;
          }
          if (!node.isFolder) {
            push(opIndex, 'delete_folder', `id "${id}" 是书签不是文件夹，删除书签请用 delete op`);
            continue;
          }
          // 同一个 op 里同时删父子会让执行顺序产生分歧：父先删则子已不存在。
          for (const other of op.ids) {
            if (other !== id && isDescendant(index, id, other)) {
              push(opIndex, 'delete_folder', `"${node.title}" 在同一个 delete_folder 里又是 "${other}" 的子孙：请只写最外层那个`);
              break;
            }
          }
        }
        break;
      }

      case 'tag': {
        if ((op.add?.length ?? 0) + (op.remove?.length ?? 0) === 0) {
          push(opIndex, 'tag', 'tag 至少要给出 add 或 remove');
        }
        const both = (op.add ?? []).filter((t) => (op.remove ?? []).includes(t));
        if (both.length > 0) {
          push(opIndex, 'tag', `同一标签不能又加又删：${both.join('、')}`);
        }
        const seen = new Set<string>();
        for (const id of op.ids) {
          if (seen.has(id)) {
            push(opIndex, 'tag', `id "${id}" 在同一个 tag 中重复出现`);
            continue;
          }
          seen.add(id);
          const node = index.byId.get(id);
          if (!node) {
            push(opIndex, 'tag', `id "${id}" 不存在`);
          } else if (node.isFolder) {
            push(opIndex, 'tag', `"${node.title}" 是文件夹：标签只挂在书签上（以 URL 为主键）`);
          }
        }
        break;
      }
    }
  });

  if (errors.length === 0) return { ok: true };

  const head = errors.slice(0, 5).map((e) => `op[${e.opIndex}] ${e.op}: ${e.message}`);
  const summary =
    errors.length === 0
      ? ''
      : `计划被整批拒绝（${errors.length} 处问题，书签未做任何变动）：\n` +
        head.map((h) => `- ${h}`).join('\n') +
        (errors.length > head.length ? `\n- …另有 ${errors.length - head.length} 处` : '');

  return { ok: false, errors, summary };
}

export type { Op };
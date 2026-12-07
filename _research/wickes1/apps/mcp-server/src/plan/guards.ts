/**
 * 防"瞎忙"的四条守卫（DESIGN §6.2）—— 全部是纯函数，不碰存储、不碰浏览器。
 *
 *   ① 零变更拒绝   ：整份计划一条实际变更都没有 → 拒绝（"已是目标状态"）
 *   ② 单夹最小规模 ：新建夹最终不足 3 条 → 拒绝（可用 plan.allow_small_folders 放行）
 *   ③ 冻结区       ：locked 子树里的任何节点/父级都不许动（无逃生开关）
 *   ④ 7 天防抖     ：同一书签 7 天内被移过就不再移（可用 plan.allow_recent_move 放行）
 *
 * 为什么放在计划校验之后：validate 管"能不能执行"，这里管"该不该执行"。
 * 两者分开，错误信息才能分别说清楚。
 */
import type { Op, PlanInput } from './schema.js';
import type { BookmarkIndex } from './tree.js';
import { resolveParent } from './tree.js';
import { normalizeUrl } from './url.js';

export type GuardCode = 'NO_CHANGE' | 'SMALL_FOLDER' | 'LOCKED' | 'TOO_RECENT';

export interface GuardIssue {
  opIndex: number;
  op: string;
  code: GuardCode;
  message: string;
}

export interface GuardOptions {
  /** 冻结区文件夹 id（id 本身及其整棵子树都冻结） */
  lockedFolderIds?: Set<string>;
  /** 书签 id -> 最近一次被移动的 ISO 时间 */
  recentMoves?: Map<string, string>;
  /** 归一化 URL -> 标签，用于判断 tag op 是否零变更 */
  tags?: Map<string, string[]>;
  now?: number;
  debounceDays?: number;
  /** 是否启用防抖（合并/迁移这类显式批量操作可关掉） */
  applyDebounce?: boolean;
}

export interface GuardResult {
  ok: boolean;
  issues: GuardIssue[];
  /** 完全空转的 op 数（全空转 → 零变更拒绝） */
  noopOps: number;
  /** 会建出来但不足 3 条的新夹 */
  smallFolders: Array<{ path: string; items: number }>;
}

const MIN_FOLDER_ITEMS = 3;
const DEFAULT_DEBOUNCE_DAYS = 7;

export function checkPlanGuards(plan: PlanInput, index: BookmarkIndex, opts: GuardOptions = {}): GuardResult {
  const issues: GuardIssue[] = [];
  const locked = opts.lockedFolderIds ?? new Set<string>();
  const now = opts.now ?? Date.now();
  const windowMs = (opts.debounceDays ?? DEFAULT_DEBOUNCE_DAYS) * 86_400_000;
  const tagMap = opts.tags ?? new Map<string, string[]>();

  /** temp -> 计划内合成 id（resolveParent 认可） */
  const created = new Map<string, string>();
  /** 合成 id -> 可读路径（只用于报错） */
  const folderLabels = new Map<string, string>();

  const resolveParentId = (ref: { id?: string; path?: string; temp?: string }): string | null => {
    const res = resolveParent(ref, index, created);
    return res.ok ? res.id : null;
  };

  const insideLocked = (id: string): boolean => {
    if (locked.has(id)) return true;
    let cursor = index.byId.get(id);
    let guard = 0;
    while (cursor && cursor.parentId && guard++ < 10_000) {
      if (locked.has(cursor.parentId)) return true;
      cursor = index.byId.get(cursor.parentId);
    }
    return false;
  };

  // ---------- 逐条 op：冻结区 ----------
  plan.ops.forEach((op, opIndex) => {
    switch (op.op) {
      case 'mkdir': {
        const parentId = resolveParentId(op.parent);
        if (parentId && index.byId.has(parentId) && insideLocked(parentId)) {
          issues.push({ opIndex, op: 'mkdir', code: 'LOCKED', message: `父级 "${index.byId.get(parentId)?.path ?? parentId}" 在冻结区里，不能新建文件夹` });
        }
        break;
      }
      case 'create': {
        const parentId = resolveParentId(op.parent);
        if (parentId && index.byId.has(parentId) && insideLocked(parentId)) {
          issues.push({ opIndex, op: 'create', code: 'LOCKED', message: `父级 "${index.byId.get(parentId)?.path ?? parentId}" 在冻结区里，不能新建书签` });
        }
        break;
      }
      case 'move': {
        const parentId = resolveParentId(op.parent);
        if (parentId && index.byId.has(parentId) && insideLocked(parentId)) {
          issues.push({ opIndex, op: 'move', code: 'LOCKED', message: `目标父级 "${index.byId.get(parentId)?.path ?? parentId}" 在冻结区里` });
        }
        const frozen = op.ids.filter((id) => insideLocked(id));
        if (frozen.length > 0) {
          const names = frozen.slice(0, 3).map((id) => index.byId.get(id)?.title ?? id).join('、');
          issues.push({ opIndex, op: 'move', code: 'LOCKED', message: `${frozen.length} 个节点在冻结区里：${names}${frozen.length > 3 ? ' 等' : ''}` });
        }
        break;
      }
      case 'update': {
        if (insideLocked(op.id)) {
          issues.push({ opIndex, op: op.op, code: 'LOCKED', message: `"${index.byId.get(op.id)?.title ?? op.id}" 在冻结区里` });
        }
        break;
      }
      case 'delete':
      case 'delete_folder':
      case 'tag': {
        const frozen = op.ids.filter((id) => insideLocked(id));
        if (frozen.length > 0) {
          const names = frozen.slice(0, 3).map((id) => index.byId.get(id)?.title ?? id).join('、');
          issues.push({ opIndex, op: op.op, code: 'LOCKED', message: `${frozen.length} 个节点在冻结区里：${names}${frozen.length > 3 ? ' 等' : ''}` });
        }
        break;
      }
    }
  });

  // ---------- 零变更 ----------
  const isNoop = (op: Op): boolean => {
    switch (op.op) {
      case 'move': {
        const parentId = resolveParentId(op.parent);
        if (!parentId) return false; // 解析失败交给 validate 报错
        return op.ids.every((id) => {
          const node = index.byId.get(id);
          if (!node) return false;
          if (node.parentId !== parentId) return false;
          if (op.index === undefined) return true;
          return node.index === op.index;
        });
      }
      case 'update': {
        const node = index.byId.get(op.id);
        if (!node) return false;
        const titleSame = op.title === undefined || op.title === node.title;
        const urlSame = op.url === undefined || op.url === node.url;
        return titleSame && urlSame;
      }
      case 'tag': {
        for (const id of op.ids) {
          const node = index.byId.get(id);
          const current = node?.url ? (tagMap.get(normalizeUrl(node.url)) ?? []) : [];
          if ((op.add ?? []).some((t) => !current.includes(t))) return false;
          if ((op.remove ?? []).some((t) => current.includes(t))) return false;
        }
        return true;
      }
      default:
        return false;
    }
  };

  const noopOps = plan.ops.filter(isNoop).length;
  if (noopOps === plan.ops.length) {
    issues.push({ opIndex: 0, op: plan.ops[0]?.op ?? '?', code: 'NO_CHANGE', message: '整份计划不会改变任何东西（已是目标状态）' });
  }

  // ---------- 单夹最小规模 ----------
  const counts = new Map<string, number>();
  const bump = (parentId: string | null): void => {
    if (!parentId) return;
    counts.set(parentId, (counts.get(parentId) ?? 0) + 1);
  };

  plan.ops.forEach((op) => {
    if (op.op === 'mkdir') {
      const parentId = resolveParentId(op.parent);
      bump(parentId);
      const parentLabel = parentId ? (folderLabels.get(parentId) ?? index.byId.get(parentId)?.path ?? '') : '';
      const synthetic = `__new__${op.temp}`;
      created.set(op.temp, synthetic);
      folderLabels.set(synthetic, parentLabel ? `${parentLabel}/${op.title}` : op.title);
      counts.set(synthetic, 0);
    } else if (op.op === 'create') {
      bump(resolveParentId(op.parent));
    } else if (op.op === 'move') {
      for (const _id of op.ids) bump(resolveParentId(op.parent));
    }
  });

  const smallFolders: Array<{ path: string; items: number }> = [];
  for (const [key, items] of counts) {
    if (!key.startsWith('__new__')) continue;
    if (items < MIN_FOLDER_ITEMS) smallFolders.push({ path: folderLabels.get(key) ?? key, items });
  }
  if (smallFolders.length > 0 && plan.allow_small_folders !== true) {
    const list = smallFolders.slice(0, 3).map((f) => `"${f.path}"（${f.items} 条）`).join('、');
    issues.push({
      opIndex: 0,
      op: 'mkdir',
      code: 'SMALL_FOLDER',
      message: `新建夹不足 ${MIN_FOLDER_ITEMS} 条会制造碎夹：${list}${smallFolders.length > 3 ? ' 等' : ''}。确实需要时在计划里加 "allow_small_folders": true`,
    });
  }

  // ---------- 7 天防抖 ----------
  if (opts.applyDebounce !== false && plan.allow_recent_move !== true && windowMs > 0 && opts.recentMoves) {
    const recent = new Set<string>();
    plan.ops.forEach((op) => {
      if (op.op !== 'move') return;
      for (const id of op.ids) {
        const at = opts.recentMoves?.get(id);
        if (!at) continue;
        const movedAt = Date.parse(at);
        if (Number.isFinite(movedAt) && now - movedAt < windowMs) recent.add(id);
      }
    });
    if (recent.size > 0) {
      const names = [...recent].slice(0, 3).map((id) => index.byId.get(id)?.title ?? id).join('、');
      issues.push({
        opIndex: 0,
        op: 'move',
        code: 'TOO_RECENT',
        message: `${recent.size} 个书签 ${opts.debounceDays ?? DEFAULT_DEBOUNCE_DAYS} 天内刚移动过：${names}${recent.size > 3 ? ' 等' : ''}。确认要再动就加 "allow_recent_move": true`,
      });
    }
  }

  return { ok: issues.length === 0, issues, noopOps, smallFolders };
}

/** 把守卫问题渲染成给 agent 看的一段话 */
export function formatGuardIssues(issues: GuardIssue[]): string {
  const head = issues.slice(0, 5).map((i) => `- op[${i.opIndex}] ${i.op}: ${i.message}`);
  return `计划被防"瞎忙"规则拦下（未做任何变更，${issues.length} 处）：\n${head.join('\n')}${issues.length > 5 ? `\n- …另有 ${issues.length - 5} 处` : ''}`;
}
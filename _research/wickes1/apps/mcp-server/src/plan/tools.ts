/**
 * 计划工具面 —— 所有写入的唯一对外入口。
 *
 * 七个工具：
 *   bookmark_plan          建计划、校验、出 diff（不改任何东西）
 *   bookmark_plan_apply    应用计划（失败自动回滚）
 *   bookmark_plan_undo     撤销（反向 op）
 *   bookmark_plan_list     看待处理计划与撤销栈
 *   bookmark_delete_folder 递归删文件夹 —— 走计划，可撤销
 *   bookmark_merge_folders 合并文件夹   —— 走计划，可撤销
 *   bookmark_deduplicate   同 URL 去重   —— 走计划，可撤销
 *
 * 后三个原先在 stdio-proxy 里直连扩展、不可撤销。现在它们只负责把意图
 * 展开成 op（见 builders.ts），落盘、执行、撤销全部复用同一条 plan 通道：
 * 预览 = 建计划，执行 = 应用计划，撤销 = bookmark_plan_undo。
 */
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Op, PlanInput, StoredPlan } from './schema.js';
import { MAX_OPS, OpSchema } from './schema.js';
import { buildIndex, isDescendant, type BookmarkIndex } from './tree.js';
import { buildDedupeOps, buildDeleteFolderOps, buildMergeOps } from './builders.js';
import { validatePlan } from './validate.js';
import { computeInverse, repairInverseOrder, summarize } from './inverse.js';
import { planToRows } from './render.js';
import { executeOps, fetchTree, type CallTool, type TagOps } from './exec.js';
import {
  clearMoves,
  deletePlan,
  listPlans,
  listUndo,
  loadPlan,
  popUndo,
  readRecentMoves,
  recordMoves,
  rererecordUndo,
  savePlan,
  pushUndo,
} from './store.js';
import { checkPlanGuards, formatGuardIssues, type GuardOptions } from './guards.js';
import { applyTagDelta, readTagIndex } from './tag-store.js';
import { appendAudit } from './audit-store.js';
import { createSnapshot, loadSnapshot } from './snapshot-store.js';
import { buildRestoreOps } from './restore.js';
import { buildMigrationOps } from './migrate.js';
import { hostOf } from './url.js';

type RawNode = { id: string; title?: string; url?: string; index?: number; parentId?: string; children?: RawNode[] };

/** 预览里最多列多少条待删节点（避免把上下文撑爆） */
const PREVIEW_LIMIT = 50;

const ok = (data: unknown) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
});
const fail = (text: string) => ({
  content: [{ type: 'text' as const, text }],
  isError: true as const,
});

// ---------------- 内部：读树 / 建计划 / 应用计划 ----------------

type ReadIndex = { ok: true; index: BookmarkIndex } | { ok: false; error: string };

async function readIndex(call: CallTool): Promise<ReadIndex> {
  try {
    return { ok: true, index: buildIndex((await fetchTree(call)) as RawNode[]) };
  } catch (err) {
    return { ok: false, error: `读取书签失败，未做任何变更：${(err as Error).message}` };
  }
}

interface DiffRowPayload {
  kind: string;
  title: string;
  from?: string;
  to?: string;
  detail?: string;
}

interface PlanPreview {
  plan_id: string;
  note: string | null;
  summary: string;
  op_count: number;
  base_digest: string;
  diff: DiffRowPayload[];
  truncated: boolean;
  /** 空转的 op 数（不影响执行，供 agent 自我纠正） */
  noop_ops: number;
}

type MakePlan =
  | { ok: true; plan: StoredPlan; preview: PlanPreview }
  | { ok: false; error: string };

interface PlanFlags {
  allowSmallFolders?: boolean;
  allowRecentMove?: boolean;
  /** 是否启用 7 天防抖（合并/迁移这类显式批量操作可关） */
  applyDebounce?: boolean;
}

/** 读冻结区、标签、移动历史 —— 守卫需要的一切 */
async function readGuardContext(call: CallTool): Promise<GuardOptions> {
  const lockedFolderIds = new Set<string>();
  try {
    const res = await call('bookmark_locks_get', {});
    if (res.status === 'success') {
      const data = res.data as { locks?: Array<{ id?: unknown }> };
      for (const entry of data.locks ?? []) {
        if (typeof entry?.id === 'string') lockedFolderIds.add(entry.id);
      }
    }
  } catch {
    // 旧扩展或文件模式没有冻结区能力：当作没有
  }
  const tagIndex = readTagIndex();
  return {
    lockedFolderIds,
    recentMoves: readRecentMoves(),
    tags: new Map(Object.entries(tagIndex.byUrl)),
  };
}

/** 只记 host，不记完整 URL（隐私） */
function hostsOfPlan(plan: PlanInput, index: BookmarkIndex): string[] {
  const hosts = new Set<string>();
  for (const op of plan.ops) {
    if (op.op === 'create') {
      const host = hostOf(op.url);
      if (host) hosts.add(host);
    } else if (op.op === 'move' || op.op === 'update') {
      for (const id of op.op === 'update' ? [op.id] : op.ids) {
        const url = index.byId.get(id)?.url;
        const host = url ? hostOf(url) : '';
        if (host) hosts.add(host);
      }
    }
    if (hosts.size >= 10) break;
  }
  return [...hosts];
}

/** 顶层分类挂在书签栏下：根容器 0 不能当 parent，所以先找根文件夹 */
function pickRootFolder(index: BookmarkIndex): string | null {
  const roots = [...index.byId.values()].filter((n) => n.parentId === '0' && n.isFolder);
  const preferred = roots.find((r) => /书签栏|收藏夹栏|Bookmarks bar|Bookmarks Toolbar/i.test(r.title));
  return (preferred ?? roots[0])?.id ?? null;
}

/** 校验 → 守卫 → 落盘 → 出 diff。任一 op 不合法或撞守卫则整批拒绝，书签零变化。 */
function makePlan(ops: Op[], note: string, index: BookmarkIndex, guards: GuardOptions, flags: PlanFlags = {}): MakePlan {
  const input: PlanInput = {
    ops,
    note,
    ...(flags.allowSmallFolders ? { allow_small_folders: true } : {}),
    ...(flags.allowRecentMove ? { allow_recent_move: true } : {}),
  };
  const check = validatePlan(input, index);
  if (!check.ok) return { ok: false, error: check.summary };

  const guardCheck = checkPlanGuards(input, index, { ...guards, applyDebounce: flags.applyDebounce });
  if (!guardCheck.ok) return { ok: false, error: formatGuardIssues(guardCheck.issues) };

  const plan = savePlan(input, index.digest);
  const { rows, truncated } = planToRows(input, index);

  return {
    ok: true,
    plan,
    preview: {
      plan_id: plan.id,
      note,
      summary: summarize(input),
      op_count: ops.length,
      base_digest: index.digest,
      diff: rows.map((r) => ({
        kind: r.kind,
        title: r.title,
        ...(r.from ? { from: r.from } : {}),
        ...(r.to ? { to: r.to } : {}),
        ...(r.detail ? { detail: r.detail } : {}),
      })),
      truncated,
      noop_ops: guardCheck.noopOps,
    },
  };
}

type ApplyData = {
  applied: number;
  summary: string;
  undo_id: string | null;
  drift_detected: boolean;
  details: string[];
};
type ApplyOutcome = { ok: true; data: ApplyData } | { ok: false; error: string };

/**
 * 应用一份已落盘的计划：重新建索引 → 复验 → 执行 → 失败精确回滚 → 记撤销 → 删计划。
 *
 * bookmark_plan_apply 与三个破坏性工具共用这一条流程，行为与返回字段保持一致
 * （含 drift_detected、undo_id），不出现"两条执行路径各有一套语义"。
 */
/** 执行计划时标签走桥侧存储，不走浏览器 */
const tagOps: TagOps = {
  apply: (add, remove) => {
    applyTagDelta(add, remove);
  },
};

async function applyStoredPlan(plan: StoredPlan, call: CallTool): Promise<ApplyOutcome> {
  const tree = await readIndex(call);
  if (!tree.ok) return { ok: false, error: tree.error };
  const index = tree.index;

  const drift = plan.baseDigest !== index.digest;
  const check = validatePlan(plan, index);
  if (!check.ok) {
    return {
      ok: false,
      error:
        `${drift ? '书签树在建计划之后发生了变化。\n' : ''}应用前复验未通过，已拒绝执行，书签零变化：\n` +
        check.errors.slice(0, 5).map((e) => `- op[${e.opIndex}] ${e.op}: ${e.message}`).join('\n'),
    };
  }

  // 应用前再过一遍守卫：建计划之后树可能变了，冻结区也可能是刚加的
  const guards = await readGuardContext(call);
  const guardCheck = checkPlanGuards(plan, index, { ...guards, applyDebounce: plan.allow_recent_move !== true });
  if (!guardCheck.ok) {
    return {
      ok: false,
      error: `${drift ? '书签树在建计划之后发生了变化。\n' : ''}${formatGuardIssues(guardCheck.issues)}`,
    };
  }

  const tagsAtStart = guards.tags ?? new Map<string, string[]>();
  const outcome = await executeOps(plan.ops, index, call, tagOps);

  if (!outcome.ok) {
    // 精确回滚：只针对真正生效过的原子操作
    let rollbackNote = '未能回滚';
    if (outcome.performed.length > 0) {
      const inv = computeInverse(index, { ops: outcome.performed }, outcome.created, tagsAtStart);
      if (inv.ok && inv.inverse.length > 0) {
        const rb = await executeOps(inv.inverse, index, call, tagOps);
        rollbackNote = rb.ok ? `已回滚 ${outcome.performed.length} 项，恢复到执行前状态` : `回滚过程中又出错：${rb.failedAt?.error}`;
      } else if (!inv.ok) {
        rollbackNote = `回滚计划无法生成：${inv.error}`;
      }
    } else {
      rollbackNote = '尚未产生任何变更';
    }

    return {
      ok: false,
      error: `计划执行失败于 op[${outcome.failedAt?.opIndex}] ${outcome.failedAt?.op}：${outcome.failedAt?.error}\n${rollbackNote}`,
    };
  }

  const inv = computeInverse(index, plan, outcome.created, tagsAtStart);
  let undoId: string | null = null;
  if (inv.ok && inv.inverse.length > 0) {
    undoId = pushUndo({
      planId: plan.id,
      planNote: plan.note,
      inverse: inv.inverse,
      summary: summarize(plan),
    }).id;
  }

  const moveIds = plan.ops.flatMap((op) => (op.op === 'move' ? op.ids : []));
  recordMoves(moveIds);
  appendAudit({
    action: 'apply',
    plan_id: plan.id,
    ...(plan.note ? { note: plan.note } : {}),
    summary: summarize(plan),
    items: outcome.outcomes.length,
    hosts: hostsOfPlan(plan, index),
  });

  deletePlan(plan.id);

  return {
    ok: true,
    data: {
      applied: outcome.outcomes.length,
      summary: summarize(plan),
      undo_id: undoId,
      drift_detected: drift,
      details: outcome.outcomes.map((o) => `${o.op}: ${o.detail ?? ''}`),
    },
  };
}

/** 统计一份 op 列表会动多少东西（删夹工具与预览共用） */
function opStats(ops: Op[]): { moved: number; removed: number; foldersRemoved: number } {
  let moved = 0;
  let removed = 0;
  let foldersRemoved = 0;
  for (const op of ops) {
    if (op.op === 'move') moved += op.ids.length;
    else if (op.op === 'delete') removed += op.ids.length;
    else if (op.op === 'delete_folder') foldersRemoved += op.ids.length;
  }
  return { moved, removed, foldersRemoved };
}

/** 列出会被删掉的节点（有界：最多 PREVIEW_LIMIT 条，超出只报总数） */
function deleteCandidates(index: BookmarkIndex, ops: Op[]) {
  const items: Array<{ id: string; kind: 'bookmark' | 'folder'; title: string; url?: string }> = [];
  let count = 0;
  for (const op of ops) {
    if (op.op !== 'delete' && op.op !== 'delete_folder') continue;
    for (const id of op.ids) {
      count++;
      if (items.length >= PREVIEW_LIMIT) continue;
      const node = index.byId.get(id);
      if (op.op === 'delete') items.push({ id, kind: 'bookmark', title: node?.title ?? id, ...(node?.url ? { url: node.url } : {}) });
      else items.push({ id, kind: 'folder', title: node?.title ?? id });
    }
  }
  return { items, count, truncated: count > items.length };
}

function folderSummary(index: BookmarkIndex, folderId: string) {
  const node = index.byId.get(folderId);
  let items = 0;
  for (const n of index.byId.values()) {
    if (n.id === folderId) continue;
    if (isDescendant(index, n.id, folderId)) items++;
  }
  return { id: folderId, title: node?.title ?? '', path: node?.path ?? '', items };
}

export function registerPlanTools(server: McpServer, call: CallTool): void {
  // ---------- 建计划 ----------
  server.registerTool(
    'bookmark_plan',
    {
      title: 'Create & Validate Bookmark Plan',
      description:
        '建立书签变更计划并校验。这是所有写入的唯一入口：本工具不修改任何书签，只返回 plan_id 与可读 diff。' +
        'ops 支持 mkdir / create / move / update / delete / delete_folder。parent 可用 {id} 或 {path:"收藏夹栏/开发"} 或 {temp:"同一计划中先建的夹"}。' +
        '任一条不合法则整批拒绝，书签零变化。校验通过后调用 bookmark_plan_apply 应用。',
      inputSchema: z.object({
        ops: z.array(OpSchema).min(1).max(MAX_OPS).describe('变更操作列表'),
        note: z.string().optional().describe('这次整理要做什么，便于日后回溯'),
        allow_small_folders: z.boolean().optional().describe('允许新建夹少于 3 条（默认拒绝，防碎夹）'),
        allow_recent_move: z.boolean().optional().describe('允许移动 7 天内动过的书签（默认拒绝，防抖）'),
      }),
    },
    async (args) => {
      const parsed = z
        .object({
          ops: z.array(OpSchema).min(1).max(MAX_OPS),
          note: z.string().optional(),
          allow_small_folders: z.boolean().optional(),
          allow_recent_move: z.boolean().optional(),
        })
        .safeParse(args);
      if (!parsed.success) {
        return fail(`计划格式不合法，未做任何变更：\n${parsed.error.issues.map((i) => `- ${i.path.join('.')}: ${i.message}`).join('\n')}`);
      }
      const input = parsed.data;

      const tree = await readIndex(call);
      if (!tree.ok) return fail(tree.error);

      const guards = await readGuardContext(call);
      const made = makePlan(input.ops, input.note ?? '', tree.index, guards, {
        allowSmallFolders: input.allow_small_folders,
        allowRecentMove: input.allow_recent_move,
      });
      if (!made.ok) return fail(made.error);

      return ok({
        ...made.preview,
        next: `确认无误后调用 bookmark_plan_apply，plan_id="${made.plan.id}"。计划保存在本地，可随时撤销。`,
      });
    },
  );

  // ---------- 应用计划 ----------
  server.registerTool(
    'bookmark_plan_apply',
    {
      title: 'Apply Bookmark Plan',
      description:
        '应用先前由 bookmark_plan 建立并通过校验的计划。执行前会重新校验一次；' +
        '若中途失败，会自动回滚已经生效的部分，保证要么全成、要么不留痕。成功后返回 undo_id，可用 bookmark_plan_undo 撤销。',
      inputSchema: z.object({
        plan_id: z.string().describe('bookmark_plan 返回的 plan_id'),
      }),
    },
    async (args) => {
      const planId = String((args as { plan_id?: unknown }).plan_id ?? '');
      const plan = loadPlan(planId);
      if (!plan) return fail(`找不到计划 "${planId}"（可能已应用或已过期）`);

      const applied = await applyStoredPlan(plan, call);
      if (!applied.ok) return fail(applied.error);
      return ok(applied.data);
    },
  );

  // ---------- 撤销 ----------
  server.registerTool(
    'bookmark_plan_undo',
    {
      title: 'Undo Last Change',
      description:
        '撤销一次已应用的计划。用反向操作精确复原，不影响其他任何节点（id 保持不变，除非是撤销删除）。' +
        '不传 undo_id 则撤销最近一次。',
      inputSchema: z.object({
        undo_id: z.string().optional().describe('撤销记录 id；省略则撤销最近一次'),
      }),
    },
    async (args) => {
      const undoId = (args as { undo_id?: unknown }).undo_id;
      const record = popUndo(typeof undoId === 'string' ? undoId : undefined);
      if (!record) return fail('没有可撤销的记录');

      const tree = await readIndex(call);
      if (!tree.ok) return fail(tree.error);

      const rb = await executeOps(repairInverseOrder(record.inverse as Op[]), tree.index, call, tagOps);
      if (!rb.ok) {
        rererecordUndo(record);
        return fail(
          `撤销失败于 op[${rb.failedAt?.opIndex}] ${rb.failedAt?.op}：${rb.failedAt?.error}\n` +
            `已恢复的是第 1 步之前的记录，撤销记录已保留，可重试。`,
        );
      }

      // 撤销后再动这些节点不该被 7 天防抖拦住
      const movedIds = (record.inverse as Op[]).flatMap((op) => (op.op === 'move' ? op.ids : []));
      clearMoves(movedIds);
      appendAudit({
        action: 'undo',
        plan_id: record.planId,
        ...(record.planNote ? { note: record.planNote } : {}),
        summary: record.summary,
        items: rb.outcomes.length,
      });

      return ok({
        undone: record.id,
        plan_id: record.planId,
        summary: record.summary,
        restored_ops: rb.outcomes.length,
        note: '删除类操作还原后 id 会变（浏览器不保留被删节点 id），内容与位置完全一致。',
      });
    },
  );

  // ---------- 列表 ----------
  server.registerTool(
    'bookmark_plan_list',
    {
      title: 'List Pending Plans & Undo Stack',
      description: '查看尚未应用的计划，以及可以撤销的历史记录。',
      inputSchema: z.object({}),
    },
    async () => {
      const plans = listPlans().map((p) => ({
        plan_id: p.id,
        note: p.note ?? null,
        created_at: p.createdAt,
        op_count: p.ops.length,
        summary: summarize(p),
      }));
      const undos = listUndo().map((u) => ({
        undo_id: u.id,
        plan_id: u.planId,
        summary: u.summary,
        applied_at: u.appliedAt,
        inverse_ops: u.inverse.length,
      }));
      return ok({ pending_plans: plans, undo_stack: undos });
    },
  );

  // ---------- 丢弃一个未应用的预览计划 ----------
  server.registerTool(
    'bookmark_plan_discard',
    {
      title: 'Discard Pending Plan',
      description:
        '丢弃一个**尚未应用**的预览计划（只删本地计划文件，不碰任何书签）。' +
        '用于清理过期预览：计划放久了，基于的书签状态可能早已变化。',
      inputSchema: z.object({
        plan_id: z.string().describe('bookmark_plan 返回的 plan_id'),
      }),
    },
    async (args) => {
      const planId = String((args as { plan_id?: unknown }).plan_id ?? '').trim();
      if (!planId) return fail('plan_id 必填');
      const plan = loadPlan(planId);
      if (!plan) return fail(`找不到计划 "${planId}"（可能已应用或已丢弃）`);
      deletePlan(planId);
      appendAudit({ action: 'plan_discard', plan_id: planId, summary: summarize(plan), items: plan.ops.length });
      return ok({ discarded: planId, summary: summarize(plan) });
    },
  );

  // ---------- 递归删文件夹（走计划，可撤销） ----------
  server.registerTool(
    'bookmark_delete_folder',
    {
      title: 'Delete Folder via Plan',
      description:
        '递归删除一个文件夹及其全部内容。**走计划、可撤销**：先出可读 diff 与 plan_id，不传 confirm 时不改任何书签；' +
        '传 confirm:true 才执行，成功后返回 undo_id，用 bookmark_plan_undo 撤销会重建整棵子树（内容与位置一致，id 会变）。' +
        '根文件夹（id 0/1/2）、不存在的 id、以及不是文件夹的 id 一律拒绝。需要备份时先调用 bookmark_export_html。',
      inputSchema: z.object({
        id: z.string().describe('要删除的文件夹 id'),
        confirm: z.boolean().optional().describe('true 才真正执行；省略或 false 时只建计划并返回 diff'),
      }),
    },
    async (args) => {
      const a = args as { id?: unknown; confirm?: unknown };
      const folderId = String(a.id ?? '').trim();

      const tree = await readIndex(call);
      if (!tree.ok) return fail(tree.error);

      const built = buildDeleteFolderOps(tree.index, folderId);
      if (!built.ok) return fail(built.error);

      const guards = await readGuardContext(call);
      const made = makePlan(built.ops, built.note, tree.index, guards);
      if (!made.ok) return fail(made.error);

      const info = folderSummary(tree.index, folderId);

      if (a.confirm !== true) {
        return ok({
          ...made.preview,
          preview: true,
          wouldDelete: { folder: info, items: info.items },
          next: `确认无误后再次调用并传 confirm:true；或调用 bookmark_plan_apply，plan_id="${made.plan.id}"。执行后可用 bookmark_plan_undo 撤销。`,
        });
      }

      const applied = await applyStoredPlan(made.plan, call);
      if (!applied.ok) return fail(applied.error);

      return ok({
        plan_id: made.plan.id,
        ...applied.data,
        deleted_folder: { id: info.id, title: info.title, path: info.path },
        deletedItems: info.items,
      });
    },
  );

  // ---------- 合并文件夹（走计划，可撤销） ----------
  server.registerTool(
    'bookmark_merge_folders',
    {
      title: 'Merge Folders via Plan',
      description:
        '把源文件夹的全部内容合并进目标文件夹。**走计划、可撤销**：返回 plan_id 与可读 diff，执行成功后返回 undo_id，' +
        '可用 bookmark_plan_undo 撤销。纯移动（不删源、无重复项）会直接执行；' +
        '一旦涉及删除（delete_source 删源夹，或 deduplicate 删掉重复书签），必须传 confirm:true，否则只出预览计划、不改任何书签。' +
        '传 dry_run:true 始终只预览。目标在源子树内、id 不存在或不是文件夹一律拒绝。',
      inputSchema: z.object({
        source_id: z.string().describe('源文件夹 id'),
        target_id: z.string().describe('目标文件夹 id'),
        delete_source: z.boolean().optional().describe('合并后删除源文件夹。默认 false'),
        deduplicate: z.boolean().optional().describe('目标已有同 URL 的书签则不搬、直接去掉。默认 false'),
        confirm: z.boolean().optional().describe('有删除动作时必须为 true 才执行'),
        dry_run: z.boolean().optional().describe('只预览：出计划不落地'),
      }),
    },
    async (args) => {
      const a = args as {
        source_id?: unknown;
        target_id?: unknown;
        delete_source?: unknown;
        deduplicate?: unknown;
        confirm?: unknown;
        dry_run?: unknown;
      };
      const sourceId = String(a.source_id ?? '').trim();
      const targetId = String(a.target_id ?? '').trim();
      const deleteSource = a.delete_source === true;
      const deduplicate = a.deduplicate === true;

      const tree = await readIndex(call);
      if (!tree.ok) return fail(tree.error);

      const built = buildMergeOps(tree.index, { sourceId, targetId, deleteSource, deduplicate });
      if (!built.ok) return fail(built.error);

      const stats = opStats(built.ops);
      if (built.ops.length === 0) {
        return ok({
          applied: 0,
          moved: 0,
          duplicates_removed: 0,
          source_deleted: false,
          message: '源文件夹是空的，没有需要合并的内容（未做任何变更）。',
        });
      }

      const guards = await readGuardContext(call);
      // 合并是用户显式发起的批量移动：不套 7 天防抖，否则"昨天刚归位"的书签会让整次合并失败
      const made = makePlan(built.ops, built.note, tree.index, guards, { allowRecentMove: true, applyDebounce: false });
      if (!made.ok) return fail(made.error);

      // 有删除动作才需要确认：纯移动只是搬家，不丢数据
      const destructive = deleteSource || stats.removed > 0 || stats.foldersRemoved > 0;
      const willExecute = a.confirm === true && a.dry_run !== true;

      if (destructive && !willExecute) {
        const candidates = deleteCandidates(tree.index, built.ops);
        return ok({
          ...made.preview,
          preview: true,
          wouldDelete: candidates.items,
          count: candidates.count,
          wouldDeleteTruncated: candidates.truncated,
          moved: stats.moved,
          next: `这次合并包含删除动作（删源夹 / 去掉重复项）。确认后传 confirm:true 执行；执行后可用 bookmark_plan_undo 撤销。`,
        });
      }

      const applied = await applyStoredPlan(made.plan, call);
      if (!applied.ok) return fail(applied.error);

      return ok({
        plan_id: made.plan.id,
        ...applied.data,
        moved: stats.moved,
        duplicates_removed: stats.removed,
        source_deleted: stats.foldersRemoved > 0,
      });
    },
  );

  // ---------- 同 URL 去重（走计划，可撤销） ----------
  server.registerTool(
    'bookmark_deduplicate',
    {
      title: 'Deduplicate Bookmarks via Plan',
      description:
        '按 URL 去重：同一范围内每组重复只留一条。**走计划、可撤销**：返回 plan_id 与可读 diff，执行成功后返回 undo_id，' +
        '可用 bookmark_plan_undo 撤销。必须显式给 folder_id 或 scope:"global"，否则拒绝（防止误对全库去重）。' +
        '传 confirm:true（且非 dry_run）才执行；没有重复时直接返回 removed:0，不建计划。',
      inputSchema: z.object({
        folder_id: z.string().optional().describe('只在这个文件夹子树内去重'),
        scope: z.enum(['global']).optional().describe('传 "global" 才在整棵树上（含"其他收藏夹"）去重'),
        keep: z.enum(['first', 'last']).optional().describe('保留哪一条：first 保留 (路径,位置) 最小的，last 保留最大的。默认 first'),
        confirm: z.boolean().optional().describe('true 才真正执行'),
        dry_run: z.boolean().optional().describe('只预览：出计划不落地'),
      }),
    },
    async (args) => {
      const a = args as { folder_id?: unknown; scope?: unknown; keep?: unknown; confirm?: unknown; dry_run?: unknown };
      const folderId = a.folder_id === undefined ? undefined : String(a.folder_id).trim();
      const scope = a.scope === 'global' ? ('global' as const) : undefined;
      const keep = a.keep === 'last' ? ('last' as const) : ('first' as const);

      const tree = await readIndex(call);
      if (!tree.ok) return fail(tree.error);

      const built = buildDedupeOps(tree.index, { ...(folderId ? { folderId } : {}), ...(scope ? { scope } : {}), keep });
      if (!built.ok) return fail(built.error);

      if (built.ops.length === 0) {
        return ok({ removed: 0, groups: 0, plan_id: null, message: '作用域内没有重复书签（未做任何变更）。' });
      }

      const guards = await readGuardContext(call);
      const made = makePlan(built.ops, built.note, tree.index, guards);
      if (!made.ok) return fail(made.error);

      const candidates = deleteCandidates(tree.index, built.ops);
      // 组数按 URL 去重统计，不受预览截断影响
      const groups = new Set(
        built.ops.flatMap((op) => (op.op === 'delete' ? op.ids.map((id) => tree.index.byId.get(id)?.url ?? id) : [])),
      ).size;

      const willExecute = a.confirm === true && a.dry_run !== true;
      if (!willExecute) {
        return ok({
          ...made.preview,
          preview: true,
          wouldDelete: candidates.items,
          count: candidates.count,
          wouldDeleteTruncated: candidates.truncated,
          next: `确认后传 confirm:true 执行；执行后可用 bookmark_plan_undo 撤销。`,
        });
      }

      const applied = await applyStoredPlan(made.plan, call);
      if (!applied.ok) return fail(applied.error);

      return ok({
        plan_id: made.plan.id,
        ...applied.data,
        removed: candidates.count,
        groups,
      });
    },
  );

  // ---------- 体系迁移（走计划，可撤销） ----------
  server.registerTool(
    'bookmark_taxonomy_migrate',
    {
      title: 'Migrate Bookmarks Into New Taxonomy',
      description:
        '把存量书签搬进**当前体系**：已在体系内的不动；规则能判定的按规则归位；判不了的收进 catch_all（默认「其他」）。' +
        '**走计划、可撤销**：默认只出预览（plan_id + 统计 + diff），传 confirm:true 才执行。不删除旧的空文件夹。' +
        '规则匹配由扩展的规则引擎完成（文件模式没有规则，会全部进 catch_all）。',
      inputSchema: z.object({
        catch_all: z.string().optional().describe('兜底分类名，必须是新体系顶层之一；默认「其他」'),
        top_levels: z.array(z.string()).optional().describe('直接给定顶层分类名（文件模式没有体系存储时用）'),
        limit: z.number().optional().describe('最多处理多少条书签，默认 1000，上限 2000'),
        confirm: z.boolean().optional().describe('true 才真正执行'),
        dry_run: z.boolean().optional().describe('true 只预览（与省略 confirm 等效）'),
      }),
    },
    async (args) => {
      const a = args as { catch_all?: unknown; top_levels?: unknown; limit?: unknown; confirm?: unknown; dry_run?: unknown };

      const tree = await readIndex(call);
      if (!tree.ok) return fail(tree.error);

      let topLevels: string[] = Array.isArray(a.top_levels)
        ? (a.top_levels as unknown[]).map((v) => String(v).trim()).filter(Boolean)
        : [];

      if (topLevels.length === 0) {
        const taxonomyRes = await call('bookmark_taxonomy_get', {});
        if (taxonomyRes.status === 'error') {
          return fail(
            `读不到当前体系，无法迁移：${taxonomyRes.error}\n` +
              '可以直接传 top_levels:["学习","开发",...] 来指定顶层分类。',
          );
        }
        const taxonomy = taxonomyRes.data as { topLevels?: string[]; nodes?: Array<{ path?: string }> };
        topLevels = taxonomy.topLevels?.length
          ? taxonomy.topLevels
          : [...new Set((taxonomy.nodes ?? []).map((n) => String(n.path ?? '').split('/')[0]).filter(Boolean))];
      }
      if (topLevels.length === 0) return fail('没有顶层分类：请先 bookmark_taxonomy_set，或直接传 top_levels');

      const catchAll = typeof a.catch_all === 'string' && a.catch_all.trim() ? a.catch_all.trim() : '其他';
      if (!topLevels.includes(catchAll)) {
        return fail(`兜底分类 "${catchAll}" 不在顶层里（顶层：${topLevels.join('、')}）。请传 catch_all。`);
      }

      const limit = Math.min(Math.max(1, typeof a.limit === 'number' ? a.limit : 1000), 2000);
      const propsRes = await call('bookmark_migration_proposals', { limit });
      if (propsRes.status === 'error') {
        return fail(`扩展侧没能给出归类建议：${propsRes.error}`);
      }
      const props = propsRes.data as {
        matched?: Array<{ id?: string; to?: string }>;
        unmatched?: Array<{ id?: string }>;
      };
      const matched = (props.matched ?? [])
        .filter((m): m is { id: string; to: string } => typeof m.id === 'string' && typeof m.to === 'string');
      const unmatched = (props.unmatched ?? []).map((u) => String(u.id ?? '')).filter(Boolean);

      const built = buildMigrationOps(tree.index, {
        topLevels,
        matched,
        unmatched,
        catchAll,
        rootId: pickRootFolder(tree.index) ?? '1',
      });
      if (!built.ok) return fail(built.error);
      if (built.ops.length === 0) {
        return ok({ applied: 0, message: '所有书签都已经在新体系里，无需迁移（未做任何变更）。', stats: built.stats });
      }

      const guards = await readGuardContext(call);
      const made = makePlan(built.ops, `迁移到体系（兜底=${catchAll}）`, tree.index, guards, {
        allowSmallFolders: true, // 体系结构是用户显式要求的，不该被"碎夹"规则挡住
        allowRecentMove: true,
        applyDebounce: false,
      });
      if (!made.ok) return fail(made.error);

      const willExecute = a.confirm === true && a.dry_run !== true;
      if (!willExecute) {
        return ok({
          ...made.preview,
          preview: true,
          stats: built.stats,
          top_levels: topLevels,
          catch_all: catchAll,
          next: `确认后传 confirm:true 执行；执行后可用 bookmark_plan_undo 撤销。旧的空文件夹不会被删除。`,
        });
      }

      const applied = await applyStoredPlan(made.plan, call);
      if (!applied.ok) return fail(applied.error);
      return ok({ plan_id: made.plan.id, ...applied.data, stats: built.stats, catch_all: catchAll });
    },
  );

  // ---------- 快照恢复（走计划，可撤销） ----------
  server.registerTool(
    'bookmark_snapshot_restore',
    {
      title: 'Restore Snapshot via Plan',
      description:
        '把书签恢复成某个快照那一刻的样子。**走计划、可撤销**：先生成并预览差异（建夹 / 移动 / 新建 / 删除），' +
        '传 confirm:true 才执行。按路径 + URL 对齐，id 会变（快照是灾备，不是撤销）。' +
        '操作数超过单计划上限（500）时会拒绝，请改用导出 HTML 的灾备路径。',
      inputSchema: z.object({
        snapshot_id: z.string().describe('bookmark_snapshot_list 返回的 id'),
        confirm: z.boolean().optional().describe('true 才真正执行'),
        dry_run: z.boolean().optional().describe('true 只预览'),
      }),
    },
    async (args) => {
      const a = args as { snapshot_id?: unknown; confirm?: unknown; dry_run?: unknown };
      const snapshotId = String(a.snapshot_id ?? '').trim();
      const snapshot = loadSnapshot(snapshotId);
      if (!snapshot) return fail(`找不到快照 "${snapshotId}"（可用 bookmark_snapshot_list 查看）`);

      const tree = await readIndex(call);
      if (!tree.ok) return fail(tree.error);

      const built = buildRestoreOps(tree.index, snapshot);
      if (!built.ok) return fail(built.error);
      if (built.ops.length === 0) {
        return ok({ applied: 0, message: '当前结构与快照完全一致，无需恢复（未做任何变更）。', stats: built.stats });
      }

      const guards = await readGuardContext(call);
      const made = makePlan(built.ops, `恢复到快照 ${snapshot.id}`, tree.index, guards, {
        allowSmallFolders: true,
        allowRecentMove: true,
        applyDebounce: false,
      });
      if (!made.ok) return fail(made.error);

      const willExecute = a.confirm === true && a.dry_run !== true;
      if (!willExecute) {
        return ok({
          ...made.preview,
          preview: true,
          stats: built.stats,
          snapshot: { id: snapshot.id, createdAt: snapshot.createdAt, note: snapshot.note ?? null },
          next: '确认后传 confirm:true 执行；执行后可用 bookmark_plan_undo 撤销这次恢复。',
        });
      }

      const applied = await applyStoredPlan(made.plan, call);
      if (!applied.ok) return fail(applied.error);
      appendAudit({ action: 'snapshot_restore', summary: `恢复到快照 ${snapshot.id}`, items: applied.data.applied });
      return ok({ plan_id: made.plan.id, ...applied.data, stats: built.stats });
    },
  );
}
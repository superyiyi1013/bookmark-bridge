/**
 * 「一键整理」的编排：规则归位 → 计划 → （用户确认后）应用。
 *
 * 为什么放在扩展里、却仍然安全：
 *   - 它**不直接写书签**，只把 move/mkdir 拼成计划，交给宿主执行（规矩 1）；
 *   - 撤销由宿主的撤销栈负责，侧边栏只是发起方；
 *   - 规则归位是确定性的（零 AI、零网络）。
 *
 * 两步式（预览 → 应用）是这一版的核心：先建计划、出 diff，用户看到去向再写。
 * 纯函数集中在这里（目录索引、op 拼装、摘要文案），方便单测。
 */
import type { ToolCallResponse } from '@chromium-bookmarks-mcp/shared';
import type { PlanToolResult } from './plan-call.js';

export type OrganizeOp =
  | { op: 'mkdir'; temp: string; parent: { id: string } | { temp: string }; title: string }
  | { op: 'move'; ids: string[]; parent: { id: string } | { temp: string } };

export interface SweepProposal {
  id: string;
  title?: string;
  to: string;
}

export interface SkippedGroup {
  path: string;
  count: number;
  reason: string;
}

export interface BuildOpsResult {
  ops: OrganizeOp[];
  moved: number;
  created: number;
  skipped: SkippedGroup[];
}

export interface RawNode {
  id: string;
  title?: string;
  url?: string;
  children?: RawNode[];
}

export interface DiffRow {
  kind: string;
  title: string;
  from?: string;
  to?: string;
}

/** 预览里最多列多少条 diff（有界输出，规矩 8） */
export const DIFF_LIMIT = 50;

/** 把「收藏夹栏」子树拍成 完整路径 → 文件夹 id */
export function buildFolderIndex(root: RawNode): Map<string, string> {
  const byPath = new Map<string, string>();
  const walk = (node: RawNode, parentPath: string): void => {
    const path = parentPath ? `${parentPath}/${node.title ?? ''}` : (node.title ?? '');
    if (!node.url) byPath.set(path, node.id);
    for (const child of node.children ?? []) walk(child, path);
  };
  walk(root, '');
  return byPath;
}

/** 规则目标路径统一挂到「收藏夹栏」下；已经带前缀的原样保留 */
function fullPathOf(target: string, rootTitle: string): string {
  const parts = target.split('/').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return '';
  return parts[0] === rootTitle ? parts.join('/') : [rootTitle, ...parts].join('/');
}

/**
 * temp 名必须满足 OpSchema 的 `^[A-Za-z0-9_-]+$`——路径里常有中文，
 * 所以按出现顺序发短 id（t0、t1…），不用路径拼。
 */
function makeTempFactory(): (path: string) => string {
  const known = new Map<string, string>();
  let seq = 0;
  return (path: string) => {
    const existing = known.get(path);
    if (existing) return existing;
    const temp = `t${seq++}`;
    known.set(path, temp);
    return temp;
  };
}

/**
 * 把 sweep 的建议拼成一条计划。
 *
 * - 目标夹已存在 → 直接 move 到 {id}
 * - 目标夹不存在 → 自上而下补 mkdir（缺哪级建哪级），再 move 到最深的 {temp}
 * - 目标路径解析不出来（空路径）→ 跳过并记账
 */
export function buildOrganizeOps(
  proposals: SweepProposal[],
  folderByPath: Map<string, string>,
  rootTitle = '收藏夹栏',
): BuildOpsResult {
  const grouped = new Map<string, string[]>();
  for (const p of proposals) {
    if (!p.id) continue;
    const key = p.to ?? '';
    const list = grouped.get(key) ?? [];
    if (!list.includes(p.id)) list.push(p.id);
    grouped.set(key, list);
  }

  const mkdirs: OrganizeOp[] = [];
  const moves: OrganizeOp[] = [];
  const createdPaths = new Set<string>();
  const skipped: SkippedGroup[] = [];
  const tempFor = makeTempFactory();
  let moved = 0;

  for (const [target, ids] of grouped) {
    const full = fullPathOf(target, rootTitle);
    if (!full) {
      skipped.push({ path: target, count: ids.length, reason: '目标路径为空' });
      continue;
    }

    const parts = full.split('/');
    let parentRef: { id: string } | { temp: string } | null = { id: '1' };
    let parentPath = '';

    for (let i = 0; i < parts.length; i++) {
      parentPath = parentPath ? `${parentPath}/${parts[i]}` : parts[i]!;
      const existing = folderByPath.get(parentPath);
      if (existing) {
        parentRef = { id: existing };
        continue;
      }
      const temp = tempFor(parentPath);
      if (!createdPaths.has(parentPath)) {
        createdPaths.add(parentPath);
        mkdirs.push({ op: 'mkdir', temp, parent: parentRef!, title: parts[i]! });
      }
      parentRef = { temp };
    }

    moves.push({ op: 'move', ids: [...ids], parent: parentRef! });
    moved += ids.length;
  }

  return { ops: [...mkdirs, ...moves], moved, created: createdPaths.size, skipped };
}

/** 从计划工具的 JSON 文本里取值（工具统一返回 content[0].text = JSON） */
export function jsonOf(result: PlanToolResult): Record<string, unknown> | null {
  const text = result.content?.map((c) => c.text).join('') ?? '';
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function textOf(result: PlanToolResult): string {
  return result.content?.map((c) => c.text).join('\n') ?? '';
}

export interface OrganizeDeps {
  sweep(): Promise<ToolCallResponse>;
  /** 读「收藏夹栏」子树（'1'） */
  subtree(): Promise<RawNode>;
  plan(toolName: string, args: Record<string, unknown>): Promise<PlanToolResult>;
}

export interface SweepStats {
  scanned: number;
  proposed: number;
  unmatched: number;
  inside: number;
}

export interface OrganizePreview {
  ok: boolean;
  /** 给用户看的一句话 */
  text: string;
  /** 建好的计划 id（未应用）；被拒或无事可做时缺省 */
  planId?: string;
  moved: number;
  created: number;
  skipped: SkippedGroup[];
  /** 目标分类 → 条数 */
  targets: Array<{ path: string; count: number }>;
  stats: SweepStats;
  diff: DiffRow[];
  diffTotal: number;
  /** 是否是因为用户点击而放行了碎夹/防抖 */
  autoAllowed?: boolean;
  /** 守卫拦截等失败原因原文（给「这次允许」开关做提示） */
  guardError?: string;
}

function summarizeSkipped(skipped: SkippedGroup[]): string {
  if (!skipped.length) return '';
  const head = skipped.slice(0, 3).map((s) => s.path || '(空路径)').join('、');
  return `跳过 ${skipped.length} 组目标（${head}${skipped.length > 3 ? ' 等' : ''}）。`;
}

function statsOf(data: Record<string, unknown>): SweepStats {
  return {
    scanned: Number(data.scanned ?? 0),
    proposed: Number(data.proposed_moves ?? (Array.isArray(data.proposals) ? data.proposals.length : 0)),
    unmatched: Number(data.unmatched ?? 0),
    inside: Number(data.already_inside_taxonomy ?? 0),
  };
}

export interface PreviewOptions {
  /**
   * 用户在当前这次预览里显式放行碎夹/防抖（界面上是一个开关）。
   * 默认 false：先按保护性规则试，被拦住再让用户决定。
   */
  allowGuards?: boolean;
}

/** 第一步：只建计划，不动书签 */
export async function previewOrganize(deps: OrganizeDeps, opts: PreviewOptions = {}): Promise<OrganizePreview> {
  const empty = (text: string, extra: Partial<OrganizePreview> = {}): OrganizePreview => ({
    ok: false,
    text,
    moved: 0,
    created: 0,
    skipped: [],
    targets: [],
    stats: { scanned: 0, proposed: 0, unmatched: 0, inside: 0 },
    diff: [],
    diffTotal: 0,
    ...extra,
  });

  const sweepRes = await deps.sweep();
  if (sweepRes.status === 'error') {
    return empty(`规则扫描失败：${sweepRes.error ?? '未知错误'}`);
  }

  const data = (sweepRes.data ?? {}) as Record<string, unknown>;
  const proposals = (data.proposals ?? []) as SweepProposal[];
  const stats = statsOf(data);

  if (!proposals.length) {
    return empty(`已是最新状态：扫描 ${stats.scanned} 条，没有需要按规则归位的书签。`, {
      ok: true,
      stats,
    });
  }

  const built = buildOrganizeOps(proposals, buildFolderIndex(await deps.subtree()));

  const targetCounts = new Map<string, number>();
  for (const p of proposals) {
    if (!p.to) continue;
    targetCounts.set(p.to, (targetCounts.get(p.to) ?? 0) + 1);
  }
  const targets = [...targetCounts.entries()].map(([path, count]) => ({ path, count }));

  if (!built.ops.length) {
    return empty(`有 ${proposals.length} 条建议，但目标路径都解析不出来，未做任何变更。`, {
      skipped: built.skipped,
      targets,
      stats,
    });
  }

  const planRes = await deps.plan('bookmark_plan', {
    ops: built.ops,
    note: '侧边栏一键整理（按规则归位）',
    ...(opts.allowGuards ? { allow_small_folders: true, allow_recent_move: true } : {}),
  });

  // 守卫是拦"自动写"的，不该连预览都挡住：被碎夹/防抖拦下时，带着
  // 「用户点击即授权」的放行开关重试一次，把 diff 摆出来让用户决定。
  // LOCKED 永远不放行（它没有逃生开关），所以重试后仍失败就如实报错。
  let finalRes = planRes;
  let autoAllowed = false;
  if (planRes.isError && isGuardError(textOf(planRes)) && !opts.allowGuards) {
    const retry = await deps.plan('bookmark_plan', {
      ops: built.ops,
      note: '侧边栏一键整理（按规则归位）',
      allow_small_folders: true,
      allow_recent_move: true,
    });
    if (!retry.isError) {
      finalRes = retry;
      autoAllowed = true;
    }
  }

  if (finalRes.isError) {
    const raw = textOf(finalRes);
    return empty(`建计划被拒绝：${raw}`, {
      skipped: built.skipped,
      targets,
      stats,
      guardError: raw,
    });
  }

  const json = jsonOf(finalRes) ?? {};
  const planId = String(json.plan_id ?? '');
  const diff = (Array.isArray(json.diff) ? json.diff : []) as DiffRow[];

  const parts = [`将移动 ${built.moved} 条`];
  if (built.created) parts.push(`新建 ${built.created} 个分类夹`);
  const skipText = summarizeSkipped(built.skipped);
  const guardNote = autoAllowed
    ? '（含只有 1~2 条的小夹，已按你的这次点击放行；不想要就点取消。）'
    : '';

  return {
    ok: true,
    text: `${parts.join('，')}。${guardNote}${skipText}确认后点「应用」才会真正写入。`,
    ...(planId ? { planId } : {}),
    moved: built.moved,
    created: built.created,
    skipped: built.skipped,
    targets,
    stats,
    autoAllowed,
    diff: diff.slice(0, DIFF_LIMIT),
    diffTotal: diff.length,
  };
}

/** 守卫类错误（可被用户显式放行的两类之外，LOCKED 不算） */
export function isGuardError(text: string): boolean {
  return /防"瞎忙"|碎夹|防抖|SMALL_FOLDER|TOO_RECENT/.test(text);
}

/** 第二步：应用预览建好的计划（可撤销） */
export async function applyOrganize(
  plan: (toolName: string, args: Record<string, unknown>) => Promise<PlanToolResult>,
  planId: string,
): Promise<{ ok: boolean; text: string; undoId?: string; planId: string }> {
  if (!planId) return { ok: false, text: '没有可应用的预览计划', planId: '' };
  const applyRes = await plan('bookmark_plan_apply', { plan_id: planId });
  if (applyRes.isError) {
    return { ok: false, text: `应用失败：${textOf(applyRes)}`, planId };
  }
  const undoId = String(jsonOf(applyRes)?.undo_id ?? '');
  return {
    ok: true,
    text: `已应用${undoId ? '，后悔就点「撤销最近一次」。' : '。'}`,
    ...(undoId ? { undoId } : {}),
    planId,
  };
}

/** 给对话里的 agent 用的整理请求（侧边栏不调模型，只准备请求） */
export function buildAgentPrompt(input: { bookmarks: number; folders: number; inbox: number }): string {
  return [
    `帮我整理收藏夹（当前 ${input.bookmarks} 条书签 / ${input.folders} 个文件夹${input.inbox ? `，待归类 ${input.inbox} 条` : ''}）。`,
    '要求：按默认体系归位；先用 bookmark_plan 出计划给我看 diff，确认后再应用；',
    '被防"瞎忙"规则拦下时说明原因，不要反复重试。',
    '整理完给我一句话报告：分了几类、移动多少条、后悔怎么撤销。',
  ].join('');
}
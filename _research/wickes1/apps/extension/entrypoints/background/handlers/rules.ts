/**
 * 规则引擎的浏览器侧接线：存储、自动归类、inbox、以及对外工具。
 *
 * 触发点两个：
 *   1. chrome.bookmarks.onCreated —— 新收藏进来时立即分类（零 AI 调用）
 *   2. bookmark_rules_sweep      —— 对已有书签跑一遍规则，**只产出建议**，
 *                                   由 agent 转成计划后应用，从而保持可撤销
 */
import type { ToolCallResponse } from '@chromium-bookmarks-mcp/shared';
import { clearFolderPathCache } from './read.js';
import {
  classify,
  isInsideTaxonomy,
  pushInbox,
  removeFromInbox,
  validateRules,
  type InboxEntry,
  type MatchInput,
  type RulesConfig,
} from '../rules/engine.js';
import { DEFAULT_RULES, DEFAULT_SETTINGS, DEFAULT_TAXONOMY, type RulesSettings, type Taxonomy } from '../rules/defaults.js';

const K_RULES = 'rulesConfig';
const K_TAXONOMY = 'taxonomy';
const K_SETTINGS = 'settings';
const K_INBOX = 'inbox';
const K_AUTOFILE_LOG = 'autoFileLog';

const AUTOFILE_LOG_LIMIT = 200;

/** 计划执行器创建节点时置位，避免"刚被 AI 放好的书签又被规则搬走" */
let suppressUntil = 0;
export function suppressAutoFile(ms = 2000): void {
  suppressUntil = Date.now() + ms;
}

// ---------------- 存储 ----------------

/** 写入 inbox 的 URL 脱敏：只留 origin + pathname，去掉可能带凭据的查询串与锚点 */
export function sanitizeInboxUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`;
  } catch {
    return url;
  }
}

async function readKey<T>(key: string, fallback: T): Promise<T> {
  try {
    const got = await chrome.storage.local.get(key);
    return (got?.[key] as T) ?? fallback;
  } catch {
    return fallback;
  }
}

async function writeKey(key: string, value: unknown): Promise<void> {
  await chrome.storage.local.set({ [key]: value });
}

export async function loadRules(): Promise<RulesConfig> {
  return readKey<RulesConfig>(K_RULES, DEFAULT_RULES);
}
export async function loadTaxonomy(): Promise<Taxonomy> {
  return readKey<Taxonomy>(K_TAXONOMY, DEFAULT_TAXONOMY);
}
export async function loadSettings(): Promise<RulesSettings> {
  return readKey<RulesSettings>(K_SETTINGS, DEFAULT_SETTINGS);
}
export async function loadInbox(): Promise<InboxEntry[]> {
  return readKey<InboxEntry[]>(K_INBOX, []);
}

interface AutoFileLogEntry {
  id: string;
  title: string;
  from: string;
  to: string;
  ruleIndex: number;
  at: number;
}

async function appendAutoFileLog(entry: AutoFileLogEntry): Promise<void> {
  const log = await readKey<AutoFileLogEntry[]>(K_AUTOFILE_LOG, []);
  await writeKey(K_AUTOFILE_LOG, [entry, ...log].slice(0, AUTOFILE_LOG_LIMIT));
}

// ---------------- 路径 ----------------

/** 从节点 id 往上拼出完整文件夹路径 */
export async function folderPathOf(nodeId: string): Promise<string> {
  const parts: string[] = [];
  let cursor: string | undefined = nodeId;
  let guard = 0;
  while (cursor && cursor !== '0' && guard++ < 200) {
    try {
      const nodes: chrome.bookmarks.BookmarkTreeNode[] = await chrome.bookmarks.get(cursor);
      const node: chrome.bookmarks.BookmarkTreeNode | undefined = nodes[0];
      if (!node) break;
      parts.unshift(node.title ?? '');
      cursor = node.parentId;
    } catch {
      break;
    }
  }
  return parts.filter(Boolean).join('/');
}

/** 在书签栏下按路径查找文件夹，不存在则逐级创建 */
export async function findOrCreateFolderPath(path: string, rootId = '1'): Promise<string> {
  const parts = path.split('/').map((s) => s.trim()).filter(Boolean);
  let parentId = rootId;
  for (const part of parts) {
    const children = await chrome.bookmarks.getChildren(parentId);
    const existing = children.find((c) => !c.url && c.title === part);
    parentId = existing ? existing.id : (await chrome.bookmarks.create({ parentId, title: part })).id;
  }
  return parentId;
}

// ---------------- 自动归类 ----------------

export interface AutoFileResult {
  action: 'moved' | 'skipped' | 'inbox' | 'no-rules';
  to?: string;
  ruleIndex?: number;
}

/**
 * 对一条新书签执行自动归类。
 * 不变量：
 *   - 只处理书签，不处理文件夹
 *   - 已经在体系内的不动（用户/AI 放好的位置受保护）
 *   - 计划执行期间产生的节点不动（suppressAutoFile）
 */
export async function autoFileNode(node: { id: string; title: string; url?: string; parentId?: string }): Promise<AutoFileResult> {
  if (!node.url) return { action: 'skipped' };
  if (Date.now() < suppressUntil) return { action: 'skipped' };

  const settings = await loadSettings();
  if (!settings.autoFileEnabled) return { action: 'skipped' };

  const config = await loadRules();
  if (!config.rules.length) return { action: 'no-rules' };

  const parentPath = await folderPathOf(node.parentId ?? '');
  const taxonomy = await loadTaxonomy();

  // 已经落在体系里 —— 不动
  if (isInsideTaxonomy(parentPath, taxonomy.topLevels)) return { action: 'skipped' };

  const input: MatchInput = { title: node.title ?? '', url: node.url, parentPath };
  const result = classify(input, config);

  if (result.hit) {
    const targetId = await findOrCreateFolderPath(result.targetPath);
    await chrome.bookmarks.move(node.id, { parentId: targetId });
    clearFolderPathCache();
    await appendAutoFileLog({
      id: node.id,
      title: node.title ?? '',
      from: parentPath,
      to: result.targetPath,
      ruleIndex: result.ruleIndex,
      at: Date.now(),
    });
    return { action: 'moved', to: result.targetPath, ruleIndex: result.ruleIndex };
  }

  if (settings.inboxEnabled) {
    const inbox = await loadInbox();
    await writeKey(
      K_INBOX,
      pushInbox(inbox, {
        id: node.id,
        title: node.title ?? '',
        url: sanitizeInboxUrl(node.url),
        parentPath,
        addedAt: Date.now(),
        reason: '没有规则命中',
      }),
    );
  }
  return { action: 'inbox' };
}

// ---------------- 工具处理函数 ----------------

export async function handleRulesGet(): Promise<ToolCallResponse> {
  const [config, settings, taxonomy, inbox, log] = await Promise.all([
    loadRules(),
    loadSettings(),
    loadTaxonomy(),
    loadInbox(),
    readKey<AutoFileLogEntry[]>(K_AUTOFILE_LOG, []),
  ]);
  return {
    status: 'success',
    data: {
      rules: config.rules,
      rule_count: config.rules.length,
      settings,
      taxonomy_id: taxonomy.id,
      taxonomy_version: taxonomy.version,
      inbox_count: inbox.length,
      recent_auto_filed: log.slice(0, 20),
    },
  };
}

export async function handleRulesSet(args: Record<string, unknown>): Promise<ToolCallResponse> {
  const checked = validateRules({ version: 1, rules: args.rules });
  if (!checked.ok) {
    return {
      status: 'error',
      error: '规则不合法，未写入：\n' + checked.issues.map((i) => `- rule[${i.ruleIndex}]: ${i.message}`).join('\n'),
    };
  }
  await writeKey(K_RULES, { ...checked.config, updatedAt: new Date().toISOString() });

  const settingsPatch = args.settings as Partial<RulesSettings> | undefined;
  if (settingsPatch && typeof settingsPatch === 'object') {
    const current = await loadSettings();
    await writeKey(K_SETTINGS, { ...current, ...settingsPatch });
  }

  return { status: 'success', data: { rule_count: checked.config.rules.length, saved: true } };
}

export async function handleTaxonomyGet(): Promise<ToolCallResponse> {
  return { status: 'success', data: await loadTaxonomy() };
}

export async function handleTaxonomySet(args: Record<string, unknown>): Promise<ToolCallResponse> {
  const tax = args.taxonomy as Taxonomy | undefined;
  if (!tax || !Array.isArray(tax.nodes) || tax.nodes.length === 0) {
    return { status: 'error', error: 'taxonomy.nodes 不能为空' };
  }
  if (tax.nodes.length > 12) {
    return { status: 'error', error: `顶层分类 ${tax.nodes.length} 个，超过 12 个会让浏览变慢，请先合并` };
  }
  const current = await loadTaxonomy();
  await writeKey(K_TAXONOMY, { ...tax, version: (current.version ?? 0) + 1 });
  return { status: 'success', data: { saved: true, version: (current.version ?? 0) + 1 } };
}

export async function handleInbox(args: Record<string, unknown>): Promise<ToolCallResponse> {
  const limit = Math.min(Number(args.limit ?? 50) || 50, 500);
  const inbox = await loadInbox();
  if (args.clear === true) {
    await writeKey(K_INBOX, []);
    return { status: 'success', data: { cleared: inbox.length } };
  }
  const removeIds = args.remove_ids;
  if (Array.isArray(removeIds) && removeIds.length > 0) {
    const removedIds = removeIds.filter((id): id is string => typeof id === 'string');
    if (removedIds.length > 0) {
      const next = removeFromInbox(inbox, removedIds);
      await writeKey(K_INBOX, next);
      return { status: 'success', data: { total: next.length, items: next.slice(0, limit), removed: inbox.length - next.length } };
    }
  }
  return { status: 'success', data: { total: inbox.length, items: inbox.slice(0, limit) } };
}

export async function handleRulesTest(args: Record<string, unknown>): Promise<ToolCallResponse> {
  const samples = args.samples as Array<{ title?: string; url?: string; parentPath?: string }> | undefined;
  if (!Array.isArray(samples) || samples.length === 0) {
    return { status: 'error', error: 'samples 必须是非空数组' };
  }
  const config = await loadRules();
  const taxonomy = await loadTaxonomy();
  const results = samples.slice(0, 200).map((s) => {
    const input: MatchInput = {
      title: String(s.title ?? ''),
      url: String(s.url ?? ''),
      parentPath: String(s.parentPath ?? ''),
    };
    const r = classify(input, config);
    return {
      title: input.title,
      url: input.url,
      ...(r.hit ? { matched_rule: r.ruleIndex, target: r.targetPath } : { matched_rule: null }),
      inside_taxonomy: isInsideTaxonomy(input.parentPath, taxonomy.topLevels),
    };
  });
  return { status: 'success', data: { results } };
}

/**
 * 对已有书签跑规则，**只产出建议**，不落库。
 * 由 agent 把建议转成 bookmark_plan 再应用，从而保持可撤销。
 */
export async function handleRulesSweep(args: Record<string, unknown>): Promise<ToolCallResponse> {
  const folderId = args.folder_id as string | undefined;
  const limit = Math.min(Number(args.limit ?? 500) || 500, 2000);

  const config = await loadRules();
  if (!config.rules.length) return { status: 'error', error: '当前没有任何规则，先调用 bookmark_rules_set' };

  const taxonomy = await loadTaxonomy();
  const rootId = folderId || '0';

  const tree = rootId === '0'
    ? await chrome.bookmarks.getTree()
    : await chrome.bookmarks.getSubTree(rootId);

  interface Flat {
    id: string;
    title: string;
    url: string;
    parentPath: string;
  }
  const flat: Flat[] = [];
  const walk = async (nodes: chrome.bookmarks.BookmarkTreeNode[], path: string) => {
    for (const n of nodes) {
      if (n.url) {
        flat.push({ id: n.id, title: n.title ?? '', url: n.url, parentPath: path });
      } else {
        const next = path ? `${path}/${n.title}` : (n.title ?? '');
        if (n.children?.length) await walk(n.children, next);
      }
    }
  };
  // getTree() 的根是空标题容器，跳过它以免路径多一级
  const top = tree.length === 1 && !tree[0].url ? (tree[0].children ?? []) : tree;
  await walk(top, '');

  const proposed: Array<{ id: string; title: string; url: string; from: string; to: string; ruleIndex: number }> = [];
  let inside = 0;
  let unmatched = 0;

  for (const item of flat) {
    if (proposed.length >= limit) break;
    if (isInsideTaxonomy(item.parentPath, taxonomy.topLevels)) {
      inside++;
      continue;
    }
    const r = classify(item, config);
    if (r.hit) {
      if (r.targetPath !== item.parentPath) {
        proposed.push({ ...item, from: item.parentPath, to: r.targetPath, ruleIndex: r.ruleIndex });
      }
    } else {
      unmatched++;
    }
  }

  return {
    status: 'success',
    data: {
      scanned: flat.length,
      already_inside_taxonomy: inside,
      proposed_moves: proposed.length,
      unmatched,
      proposals: proposed.slice(0, 200),
      next: proposed.length
        ? '把这些建议转成 bookmark_plan（ops: [{op:"move", ids:[...], parent:{path:...}}]）即可应用并保留撤销能力'
        : '没有需要移动的书签',
    },
  };
}
// ---------------- 体系迁移建议 ----------------

/**
 * 给"体系迁移"用的批量归类建议：只读，不改书签。
 *
 * 与 sweep 的区别：sweep 只返回"规则命中且位置不同"的建议；迁移还需要知道
 * **判不了的书签**（它们要进兜底分类），所以这里两边都返回。
 */
export async function handleMigrationProposals(args: Record<string, unknown>): Promise<ToolCallResponse> {
  const limit = Math.min(Math.max(1, Number(args.limit ?? 1000) || 1000), 2000);
  const config = await loadRules();
  const taxonomy = await loadTaxonomy();

  interface Flat {
    id: string;
    title: string;
    url: string;
    parentPath: string;
  }
  const flat: Flat[] = [];
  const walk = (nodes: chrome.bookmarks.BookmarkTreeNode[], path: string): void => {
    for (const n of nodes) {
      if (n.url) {
        flat.push({ id: n.id, title: n.title ?? '', url: n.url, parentPath: path });
      } else {
        const next = path ? `${path}/${n.title}` : (n.title ?? '');
        if (n.children?.length) walk(n.children, next);
      }
    }
  };
  const top = (await chrome.bookmarks.getTree()).flatMap((n) => n.children ?? []);
  walk(top, '');

  const matched: Array<{ id: string; title: string; from: string; to: string }> = [];
  const unmatched: Array<{ id: string; title: string; from: string }> = [];
  let inside = 0;

  for (const item of flat) {
    if (isInsideTaxonomy(item.parentPath, taxonomy.topLevels)) {
      inside++;
      continue;
    }
    const result = classify(item, config);
    if (result.hit && result.targetPath !== item.parentPath) {
      matched.push({ id: item.id, title: item.title, from: item.parentPath, to: result.targetPath });
    } else {
      unmatched.push({ id: item.id, title: item.title, from: item.parentPath });
    }
  }

  return {
    status: 'success',
    data: {
      scanned: flat.length,
      inside_taxonomy: inside,
      matched_count: matched.length,
      unmatched_count: unmatched.length,
      matched: matched.slice(0, limit),
      unmatched: unmatched.slice(0, limit),
      truncated: matched.length > limit || unmatched.length > limit,
      rules_count: config.rules.length,
      taxonomy_version: taxonomy.version,
      next: '交给 bookmark_taxonomy_migrate 生成计划：规则命中的按规则归位，其余进兜底分类。',
    },
  };
}

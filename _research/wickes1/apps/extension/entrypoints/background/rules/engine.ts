/**
 * 规则引擎（纯逻辑，不依赖任何浏览器 API）。
 *
 * 这是整个产品的差异点所在：AI 只负责"定一次策略"，之后每一条新收藏
 * 都在浏览器本地完成分类，零模型调用、零延迟、零等待。
 */

export interface RuleWhen {
  /** 域名后缀匹配：github.com 也命中 gist.github.com */
  domain?: string[];
  /** URL 子串匹配 */
  urlContains?: string[];
  /** 标题正则（忽略大小写） */
  titleMatches?: string;
  /** 只在这些父级路径下生效（前缀匹配） */
  parentPathIn?: string[];
}

export interface Rule {
  id?: string;
  when: RuleWhen;
  then: { path: string };
}

export interface RulesConfig {
  version: number;
  rules: Rule[];
  updatedAt?: string;
}

export interface MatchInput {
  title: string;
  url: string;
  /** 书签当前所在的文件夹路径，如 "收藏夹栏/综合资源" */
  parentPath: string;
}

export type ClassifyResult =
  | { hit: true; ruleIndex: number; ruleId?: string; targetPath: string }
  | { hit: false };

/** 取归一化主机名（去 www.） */
export function hostOf(url: string): string {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host.startsWith('www.') ? host.slice(4) : host;
  } catch {
    return '';
  }
}

function domainMatches(host: string, candidate: string): boolean {
  const d = candidate.trim().toLowerCase();
  if (!d) return false;
  return host === d || host.endsWith(`.${d}`);
}

/** 一条规则的条件之间是 AND；同一个条件数组内部是 OR */
export function matchWhen(input: MatchInput, when: RuleWhen): boolean {
  const conditions: boolean[] = [];

  if (when.domain?.length) {
    const host = hostOf(input.url);
    conditions.push(when.domain.some((d) => domainMatches(host, d)));
  }

  if (when.urlContains?.length) {
    const url = input.url;
    conditions.push(when.urlContains.some((s) => s && url.includes(s)));
  }

  if (when.titleMatches) {
    try {
      conditions.push(new RegExp(when.titleMatches, 'i').test(input.title));
    } catch {
      // 正则写错了视为不匹配，绝不因此把书签乱放
      conditions.push(false);
    }
  }

  if (when.parentPathIn?.length) {
    conditions.push(
      when.parentPathIn.some((p) => {
        const prefix = p.trim();
        return prefix !== '' && (input.parentPath === prefix || input.parentPath.startsWith(`${prefix}/`));
      }),
    );
  }

  // 一条条件都没有的规则永远不匹配——防止空规则吞掉所有书签
  if (conditions.length === 0) return false;
  return conditions.every(Boolean);
}

/** 按顺序匹配，第一条命中的胜出（规则顺序即优先级） */
export function classify(input: MatchInput, config: RulesConfig | null | undefined): ClassifyResult {
  if (!config?.rules?.length) return { hit: false };
  for (let i = 0; i < config.rules.length; i++) {
    const rule = config.rules[i];
    if (matchWhen(input, rule.when)) {
      return { hit: true, ruleIndex: i, ruleId: rule.id, targetPath: rule.then.path };
    }
  }
  return { hit: false };
}

export interface RuleIssue {
  ruleIndex: number;
  message: string;
}

export function validateRules(config: unknown): { ok: true; config: RulesConfig } | { ok: false; issues: RuleIssue[] } {
  const issues: RuleIssue[] = [];
  const cfg = config as RulesConfig | null;
  if (!cfg || typeof cfg !== 'object' || !Array.isArray(cfg.rules)) {
    return { ok: false, issues: [{ ruleIndex: -1, message: '配置必须是 { version, rules: [] }' }] };
  }

  cfg.rules.forEach((rule, i) => {
    if (!rule || typeof rule !== 'object') {
      issues.push({ ruleIndex: i, message: '规则不是对象' });
      return;
    }
    if (!rule.when || typeof rule.when !== 'object') {
      issues.push({ ruleIndex: i, message: '缺少 when' });
    } else if (!hasAnyCondition(rule.when)) {
      issues.push({ ruleIndex: i, message: 'when 里至少要有一个条件（空规则会吞掉所有新书签）' });
    } else if (rule.when.titleMatches) {
      try {
        new RegExp(rule.when.titleMatches, 'i');
      } catch {
        issues.push({ ruleIndex: i, message: `titleMatches 不是合法正则：${rule.when.titleMatches}` });
      }
    }
    const path = rule.then?.path;
    if (typeof path !== 'string' || path.trim() === '') {
      issues.push({ ruleIndex: i, message: '缺少 then.path' });
    } else if (path.split('/').some((seg) => seg.trim() === '')) {
      issues.push({ ruleIndex: i, message: `then.path 有空段："${path}"` });
    }
  });

  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, config: { version: cfg.version ?? 1, rules: cfg.rules } };
}

function hasAnyCondition(when: RuleWhen): boolean {
  return Boolean(
    (when.domain && when.domain.length > 0) ||
      (when.urlContains && when.urlContains.length > 0) ||
      when.titleMatches ||
      (when.parentPathIn && when.parentPathIn.length > 0),
  );
}

/** 路径的第一段，用于判断"是否已经落在体系里" */
/**
 * 各浏览器的根文件夹名。真实书签路径会带上这一层
 * （Chrome: "收藏夹栏/开发/STM32"；Firefox: "Bookmarks Toolbar/开发"），
 * 而体系里的顶层分类挂在它下面，所以判断"是否在体系内"时要把这一层剥掉。
 */
const ROOT_FOLDER_TITLES = new Set([
  '书签栏',
  '收藏夹栏',
  '其他收藏夹',
  '移动设备书签',
  'Bookmarks bar',
  'Bookmarks Toolbar',
  'Other bookmarks',
  'Mobile bookmarks',
]);

export function topLevelOf(path: string): string {
  const parts = path
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length > 1 && ROOT_FOLDER_TITLES.has(parts[0])) return parts[1];
  return parts[0] ?? '';
}

/**
 * 已经处在体系内的书签不再动。
 * 这条让"用户手动放好的东西"和"AI 整理过的结果"都不会被规则二次搬运。
 */
export function isInsideTaxonomy(path: string, topLevels: string[]): boolean {
  if (!path) return false;
  const top = topLevelOf(path);
  return topLevels.includes(top);
}

export interface InboxEntry {
  id: string;
  title: string;
  url: string;
  parentPath: string;
  addedAt: number;
  /** 为什么没归位：没规则命中 / 落在体系外 */
  reason: string;
}

/** inbox 上限：只留最近的，避免无限膨胀 */
export const INBOX_LIMIT = 500;

export function pushInbox(list: InboxEntry[], entry: InboxEntry): InboxEntry[] {
  const next = [entry, ...list.filter((e) => e.id !== entry.id)];
  return next.slice(0, INBOX_LIMIT);
}

/**
 * 从 inbox 里划掉指定 id 的条目（已处理完的条目不再留在队列里）。
 * 保持原顺序、未知 id 忽略、空 ids 原样返回。
 */
export function removeFromInbox(list: InboxEntry[], ids: string[]): InboxEntry[] {
  if (!ids?.length) return list;
  const remove = new Set(ids);
  return list.filter((e) => !remove.has(e.id));
}
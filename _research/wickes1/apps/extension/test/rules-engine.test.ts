import { describe, expect, test } from 'bun:test';
import {
  classify,
  hostOf,
  isInsideTaxonomy,
  matchWhen,
  pushInbox,
  removeFromInbox,
  topLevelOf,
  validateRules,
  INBOX_LIMIT,
  type InboxEntry,
  type RulesConfig,
} from '../entrypoints/background/rules/engine.js';
import { sanitizeInboxUrl } from '../entrypoints/background/handlers/rules.js';

const cfg = (rules: RulesConfig['rules']): RulesConfig => ({ version: 1, rules });

describe('hostOf', () => {
  test('去 www、转小写', () => {
    expect(hostOf('https://www.GitHub.com/a')).toBe('github.com');
    expect(hostOf('http://gist.github.com/x')).toBe('gist.github.com');
  });
  test('非法 URL 返回空串', () => {
    expect(hostOf('不是网址')).toBe('');
  });
});

describe('matchWhen — 条件之间 AND，数组内部 OR', () => {
  const input = { title: '菜鸟教程', url: 'https://www.runoob.com/c/', parentPath: '收藏夹栏/综合资源' };

  test('域名精确匹配', () => {
    expect(matchWhen(input, { domain: ['runoob.com'] })).toBe(true);
  });

  test('域名后缀匹配（子域也算）', () => {
    expect(matchWhen({ ...input, url: 'https://gist.github.com/x' }, { domain: ['github.com'] })).toBe(true);
  });

  test('域名不匹配', () => {
    expect(matchWhen(input, { domain: ['github.com'] })).toBe(false);
  });

  test('不会被相似域名骗过', () => {
    expect(matchWhen({ ...input, url: 'https://notgithub.com/x' }, { domain: ['github.com'] })).toBe(false);
  });

  test('数组内部任一命中即可', () => {
    expect(matchWhen(input, { domain: ['github.com', 'runoob.com'] })).toBe(true);
  });

  test('多个条件必须同时满足', () => {
    expect(matchWhen(input, { domain: ['runoob.com'], titleMatches: '菜鸟' })).toBe(true);
    expect(matchWhen(input, { domain: ['runoob.com'], titleMatches: '洛谷' })).toBe(false);
  });

  test('标题正则忽略大小写', () => {
    expect(matchWhen({ ...input, title: 'TUTORIAL for Go' }, { titleMatches: 'tutorial' })).toBe(true);
  });

  test('非法正则视为不匹配，不会乱放', () => {
    expect(matchWhen(input, { titleMatches: '[' })).toBe(false);
  });

  test('空条件永远不匹配（否则会吞掉所有书签）', () => {
    expect(matchWhen(input, {})).toBe(false);
    expect(matchWhen(input, { domain: [] })).toBe(false);
  });

  test('parentPathIn 前缀匹配', () => {
    expect(matchWhen(input, { parentPathIn: ['收藏夹栏/综合资源'] })).toBe(true);
    expect(matchWhen(input, { parentPathIn: ['收藏夹栏'] })).toBe(true);
    expect(matchWhen(input, { parentPathIn: ['收藏夹栏/开发资源网站'] })).toBe(false);
  });
});

describe('classify — 按顺序匹配，第一条命中生效', () => {
  const input = { title: '某个 GitHub 仓库', url: 'https://github.com/a/b', parentPath: '收藏夹栏' };

  test('无规则时不命中', () => {
    expect(classify(input, null)).toEqual({ hit: false });
    expect(classify(input, cfg([]))).toEqual({ hit: false });
  });

  test('命中并给出目标路径', () => {
    const r = classify(input, cfg([{ id: 'r1', when: { domain: ['github.com'] }, then: { path: '开发/代码托管' } }]));
    expect(r).toEqual({ hit: true, ruleIndex: 0, ruleId: 'r1', targetPath: '开发/代码托管' });
  });

  test('顺序即优先级：前一条胜出', () => {
    const r = classify(
      input,
      cfg([
        { id: 'first', when: { domain: ['github.com'] }, then: { path: '学习/代码' } },
        { id: 'second', when: { domain: ['github.com'] }, then: { path: '开发/代码托管' } },
      ]),
    );
    expect(r.hit && r.targetPath).toBe('学习/代码');
  });
});

describe('validateRules', () => {
  test('合法配置通过', () => {
    const r = validateRules({ version: 1, rules: [{ when: { domain: ['a.com'] }, then: { path: '开发' } }] });
    expect(r.ok).toBe(true);
  });

  test('空 when 被拒（防止吞掉全部新书签）', () => {
    const r = validateRules({ version: 1, rules: [{ when: {}, then: { path: '开发' } }] });
    expect(r.ok).toBe(false);
  });

  test('非法正则被拒', () => {
    const r = validateRules({ version: 1, rules: [{ when: { titleMatches: '([' }, then: { path: '开发' } }] });
    expect(r.ok).toBe(false);
  });

  test('缺少 then.path 被拒', () => {
    const r = validateRules({ version: 1, rules: [{ when: { domain: ['a.com'] }, then: { path: '' } }] });
    expect(r.ok).toBe(false);
  });

  test('路径有空段被拒', () => {
    const r = validateRules({ version: 1, rules: [{ when: { domain: ['a.com'] }, then: { path: '开发//代码' } }] });
    expect(r.ok).toBe(false);
  });

  test('结构不对被拒', () => {
    expect(validateRules(null).ok).toBe(false);
    expect(validateRules({ rules: 'x' }).ok).toBe(false);
  });
});

describe('体系内外判断', () => {
  const top = ['开发', '学习', '娱乐'];

  test('顶层名取值', () => {
    expect(topLevelOf('开发/代码托管')).toBe('开发');
    expect(topLevelOf('')).toBe('');
  });

  test('在体系内就不再动它', () => {
    // 真实书签路径带根夹前缀（收藏夹栏/…），判断时要把它剥掉——
    // 否则"已在体系内不动"永远不成立（这是 C 步的潜伏 bug，D/P0 迁移时才发现）
    expect(isInsideTaxonomy('收藏夹栏/开发/代码托管', top)).toBe(true);
    expect(isInsideTaxonomy('其他收藏夹/开发', top)).toBe(true);
    expect(isInsideTaxonomy('开发/代码托管', top)).toBe(true);
    expect(isInsideTaxonomy('开发', top)).toBe(true);
    expect(isInsideTaxonomy('综合资源', top)).toBe(false);
    expect(isInsideTaxonomy('收藏夹栏/综合资源', top)).toBe(false);
  });
});

describe('inbox', () => {
  const entry = (id: string): InboxEntry => ({ id, title: id, url: `https://${id}.com`, parentPath: '', addedAt: 0, reason: '' });

  test('同 id 去重并置顶', () => {
    const next = pushInbox([entry('a'), entry('b')], entry('b'));
    expect(next.map((e) => e.id)).toEqual(['b', 'a']);
  });

  test('超过上限截断', () => {
    let list: InboxEntry[] = [];
    for (let i = 0; i < INBOX_LIMIT + 20; i++) list = pushInbox(list, entry(`n${i}`));
    expect(list.length).toBe(INBOX_LIMIT);
  });
});

describe('removeFromInbox', () => {
  const entry = (id: string): InboxEntry => ({ id, title: id, url: `https://${id}.com`, parentPath: '', addedAt: 0, reason: '' });
  const list = (ids: string[]): InboxEntry[] => ids.map(entry);

  test('移除指定 id，其余保留并保持原顺序', () => {
    expect(removeFromInbox(list(['a', 'b', 'c']), ['b']).map((e) => e.id)).toEqual(['a', 'c']);
  });

  test('未知 id 被忽略', () => {
    expect(removeFromInbox(list(['a', 'b']), ['zzz', 'a']).map((e) => e.id)).toEqual(['b']);
  });

  test('空数组原样返回', () => {
    const original = list(['a', 'b']);
    expect(removeFromInbox(original, [])).toBe(original);
  });

  test('全部移除后为空数组', () => {
    expect(removeFromInbox(list(['a', 'b']), ['a', 'b'])).toEqual([]);
  });

  test('部分移除不重排剩余条目', () => {
    expect(removeFromInbox(list(['a', 'b', 'c', 'd']), ['a', 'd']).map((e) => e.id)).toEqual(['b', 'c']);
  });
});

describe('sanitizeInboxUrl — 写入 inbox 前脱敏', () => {
  test('去掉查询串与锚点，只留 origin + pathname', () => {
    expect(sanitizeInboxUrl('https://example.com/a/b?token=secret&x=1#frag')).toBe('https://example.com/a/b');
  });

  test('没有查询串时原样保留', () => {
    expect(sanitizeInboxUrl('https://example.com/a/b')).toBe('https://example.com/a/b');
  });

  test('非法 URL 原样返回（不猜、不丢）', () => {
    expect(sanitizeInboxUrl('不是网址')).toBe('不是网址');
  });
});
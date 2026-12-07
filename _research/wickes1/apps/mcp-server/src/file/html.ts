/**
 * Netscape Bookmark HTML 的解析与渲染 —— 文件模式的字节层。
 *
 * 为什么手写而不用 DOM 库：这里只需要认出五种标签（DL / DT / H3 / A / DD），
 * 浏览器导出的格式稳定、方言少（Chrome / Edge / Firefox 同源）。
 * 手写换来零依赖与可单测；代价是得自己处理实体与属性引号。
 *
 * 刻意不保留的东西：
 *  - ICON：多半是 data: URI，留着只会把状态文件撑大，浏览器导入后会自己重新抓；
 *  - <DD> 描述：浏览器导出里基本不出现，出现也不影响归类。
 *
 * 解析是宽容的：缺 <p>、属性顺序任意、空文件夹（<DL><p></DL><p>）、
 * 单双引号混用都能吃下；遇到不认识的标签一律跳过，不报错。
 */

export interface RawNode {
  title: string;
  /** 有 url 即书签，没有即文件夹 */
  url?: string;
  /** 毫秒；来自导出文件的 ADD_DATE（秒） */
  dateAdded?: number;
  /** 毫秒；文件夹的 LAST_MODIFIED（秒） */
  lastModified?: number;
  /** PERSONAL_TOOLBAR_FOLDER="true" */
  toolbar?: boolean;
  children?: RawNode[];
}

const MS = 1000;

function secondsToMs(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const secs = Number(raw);
  if (!Number.isFinite(secs) || secs <= 0) return undefined;
  return Math.round(secs * MS);
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
};

export function decodeEntities(input: string): string {
  return input.replace(/&(#[xX]?[0-9A-Fa-f]+|[A-Za-z][A-Za-z0-9]*);/g, (whole, body: string) => {
    if (body[0] === '#') {
      const hex = body[1] === 'x' || body[1] === 'X';
      const code = Number.parseInt(hex ? body.slice(2) : body.slice(1), hex ? 16 : 10);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        try {
          return String.fromCodePoint(code);
        } catch {
          return whole;
        }
      }
      return whole;
    }
    const named = NAMED_ENTITIES[body.toLowerCase()];
    return named ?? whole;
  });
}

export function escapeHtmlText(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** 属性名统一大写，值解码；引号可为双引号、单引号或无引号 */
function parseAttrs(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || !raw.trim()) return out;
  const re = /([A-Za-z_:][-A-Za-z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;
  for (const m of raw.matchAll(re)) {
    const key = m[1].toUpperCase();
    const value = m[2] ?? m[3] ?? m[4] ?? '';
    out[key] = decodeEntities(value);
  }
  return out;
}

/**
 * 解析浏览器导出的书签 HTML，返回顶层根文件夹（收藏夹栏 / 其他收藏夹 / …）。
 * 最外层那个 <DL> 只是容器，不产生节点。
 */
export function parseNetscapeHtml(html: string): RawNode[] {
  const roots: RawNode[] = [];
  /** 打开中的文件夹；栈顶是当前父级 */
  const stack: RawNode[] = [];
  /** 刚闭合的 <H3>，等它的 <DL> 来认领 */
  let pendingFolder: RawNode | null = null;
  let capture: { kind: 'folder' | 'link'; attrs: Record<string, string> } | null = null;
  let buffer = '';

  const attach = (node: RawNode): void => {
    const parent = stack[stack.length - 1];
    if (parent) (parent.children ??= []).push(node);
    else roots.push(node);
  };

  const text = html
    .replace(/\r\n?/g, '\n')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<!DOCTYPE[^>]*>/gi, '');

  const tokenRe = /<(\/?)([A-Za-z][A-Za-z0-9]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>|([^<]+)/g;

  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(text)) !== null) {
    const closing = m[1] === '/';
    const name = m[2]?.toUpperCase();
    const rawAttrs = m[3] ?? '';
    const plain = m[4];

    if (plain !== undefined) {
      if (capture) buffer += plain;
      continue;
    }

    switch (name) {
      case 'DL': {
        if (closing) {
          if (stack.length > 0) stack.pop();
        } else if (pendingFolder) {
          stack.push(pendingFolder);
          pendingFolder = null;
        }
        break;
      }

      case 'DT': {
        // 文件夹若没有紧跟 <DL>，说明它是空的；下一个条目到来时丢掉待认领状态
        if (!closing) pendingFolder = null;
        break;
      }

      case 'H3': {
        if (closing) {
          const attrs = capture?.attrs ?? {};
          const node: RawNode = { title: decodeEntities(buffer).trim() };
          const added = secondsToMs(attrs.ADD_DATE);
          if (added !== undefined) node.dateAdded = added;
          const modified = secondsToMs(attrs.LAST_MODIFIED);
          if (modified !== undefined) node.lastModified = modified;
          if ((attrs.PERSONAL_TOOLBAR_FOLDER ?? '').toLowerCase() === 'true') node.toolbar = true;
          attach(node);
          pendingFolder = node;
          buffer = '';
          capture = null;
        } else {
          capture = { kind: 'folder', attrs: parseAttrs(rawAttrs) };
          buffer = '';
        }
        break;
      }

      case 'A': {
        if (closing) {
          const attrs = capture?.attrs ?? {};
          const href = attrs.HREF;
          const title = decodeEntities(buffer).trim();
          buffer = '';
          capture = null;
          if (href === undefined) break; // 没有 HREF 的锚点不是书签
          const node: RawNode = { title, url: href };
          const added = secondsToMs(attrs.ADD_DATE);
          if (added !== undefined) node.dateAdded = added;
          attach(node);
        } else {
          capture = { kind: 'link', attrs: parseAttrs(rawAttrs) };
          buffer = '';
        }
        break;
      }

      default:
        // H1 / TITLE / META / DD / P 等一律忽略
        break;
    }
  }

  return roots;
}

/** 按浏览器导出的格式渲染；ADD_DATE 等能保留的字段一律保留 */
export function renderNetscapeHtml(roots: RawNode[]): string {
  const lines: string[] = [
    '<!DOCTYPE NETSCAPE-Bookmark-file-1>',
    '<!-- This is an automatically generated file. Do not edit. -->',
    '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
    '<TITLE>Bookmarks</TITLE>',
    '<H1>Bookmarks</H1>',
    '<DL><p>',
  ];
  for (const node of roots) renderNode(node, 1, lines);
  lines.push('</DL><p>');
  return `${lines.join('\n')}\n`;
}

function renderNode(node: RawNode, depth: number, out: string[]): void {
  const pad = '    '.repeat(depth);
  const added = node.dateAdded !== undefined ? String(Math.floor(node.dateAdded / MS)) : '';

  if (node.url !== undefined) {
    const attrs = [`HREF="${escapeHtmlText(node.url)}"`];
    if (added) attrs.push(`ADD_DATE="${added}"`);
    out.push(`${pad}<DT><A ${attrs.join(' ')}>${escapeHtmlText(node.title)}</A>`);
    return;
  }

  const folderAttrs: string[] = [];
  if (added) folderAttrs.push(`ADD_DATE="${added}"`);
  if (node.lastModified !== undefined) folderAttrs.push(`LAST_MODIFIED="${Math.floor(node.lastModified / MS)}"`);
  if (node.toolbar) folderAttrs.push('PERSONAL_TOOLBAR_FOLDER="true"');
  out.push(`${pad}<DT><H3${folderAttrs.length ? ` ${folderAttrs.join(' ')}` : ''}>${escapeHtmlText(node.title)}</H3>`);
  out.push(`${pad}<DL><p>`);
  for (const child of node.children ?? []) renderNode(child, depth + 1, out);
  out.push(`${pad}</DL><p>`);
}

/** 书签/文件夹计数（文件夹不计根容器） */
export function countNodes(roots: RawNode[]): { bookmarks: number; folders: number } {
  let bookmarks = 0;
  let folders = 0;
  const walk = (nodes: RawNode[]): void => {
    for (const node of nodes) {
      if (node.url === undefined) {
        folders++;
        walk(node.children ?? []);
      } else {
        bookmarks++;
      }
    }
  };
  walk(roots);
  return { bookmarks, folders };
}
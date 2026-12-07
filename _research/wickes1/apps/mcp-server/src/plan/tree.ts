/**
 * 树索引 —— 把扩展返回的树拍平成便于校验与算反向操作的结构。
 */
import { createHash } from 'node:crypto';

export interface NodeInfo {
  id: string;
  parentId: string | null;
  index: number;
  title: string;
  url?: string;
  /** 归一化路径，根节点为 "" */
  path: string;
  isFolder: boolean;
}

export interface BookmarkIndex {
  byId: Map<string, NodeInfo>;
  /** 路径 -> 文件夹 id；重名路径保留第一个并记入 ambiguous */
  folderByPath: Map<string, string>;
  ambiguousPaths: Set<string>;
  roots: string[];
  /** 全量指纹，用于判断计划是否基于过期状态 */
  digest: string;
}

interface RawNode {
  id: string;
  title?: string;
  url?: string;
  index?: number;
  parentId?: string;
  children?: RawNode[];
}

const ROOT_CONTAINER_ID = '0';

export function buildIndex(tree: RawNode[]): BookmarkIndex {
  const byId = new Map<string, NodeInfo>();
  const folderByPath = new Map<string, string>();
  const ambiguousPaths = new Set<string>();
  const roots: string[] = [];
  const flat: string[] = [];

  const walk = (nodes: RawNode[], parentId: string | null, parentPath: string) => {
    nodes.forEach((node, i) => {
      const isFolder = !node.url;
      const title = node.title ?? '';
      const index = typeof node.index === 'number' ? node.index : i;
      // 文件夹的 path 是它自己的完整路径；书签的 path 是**它所在的文件夹**，
      // 这样 `from` 读起来就是"原来在 收藏夹栏/综合资源"，而不是带上它自己的标题。
      const path = isFolder ? (parentPath ? `${parentPath}/${title}` : title) : parentPath;

      const info: NodeInfo = {
        id: node.id,
        parentId,
        index,
        title,
        url: node.url,
        path,
        isFolder,
      };
      byId.set(node.id, info);
      flat.push(`${node.id}:${path}:${node.url ?? ''}`);

      if (isFolder) {
        if (parentId === null && node.id !== ROOT_CONTAINER_ID) roots.push(node.id);
        if (path) {
          if (folderByPath.has(path)) ambiguousPaths.add(path);
          else folderByPath.set(path, node.id);
        }
        if (node.children?.length) walk(node.children, node.id, path);
      }
    });
  };

  walk(tree, null, '');

  const digest = createHash('sha1').update(flat.sort().join('\n')).digest('hex').slice(0, 16);
  return { byId, folderByPath, ambiguousPaths, roots, digest };
}

export type ResolveResult =
  | {
      ok: true;
      id: string;
    }
  | {
      ok: false;
      error: string;
      candidates?: Array<{ path: string; id: string }>;
    };

/** 把 parent 引用解析成真实文件夹 id；temp 引用在 created 里查 */
export function resolveParent(
  ref: { id?: string; path?: string; temp?: string },
  index: BookmarkIndex,
  created: Map<string, string>,
): ResolveResult {
  if (ref.temp !== undefined) {
    const id = created.get(ref.temp);
    if (!id) return { ok: false, error: `parent ref temp:"${ref.temp}" 指向本计划中尚未创建的文件夹` };
    return { ok: true, id };
  }

  if (ref.id !== undefined) {
    const node = index.byId.get(ref.id);
    if (!node) return { ok: false, error: `parent id "${ref.id}" 不存在` };
    if (!node.isFolder) return { ok: false, error: `parent id "${ref.id}" 是书签不是文件夹` };
    return { ok: true, id: ref.id };
  }

  const path = ref.path ?? '';
  const normalized = normalizePath(path);
  if (!normalized) return { ok: false, error: 'parent path 为空' };
  if (index.ambiguousPaths.has(normalized)) {
    const candidates = [...index.byId.values()]
      .filter((n) => n.isFolder && normalizePath(n.path) === normalized)
      .map((n) => ({ path: n.path, id: n.id }));
    return { ok: false, error: `parent path "${path}" 有歧义，存在多个同名文件夹`, candidates };
  }
  const id = index.folderByPath.get(normalized);
  if (!id) return { ok: false, error: `parent path "${path}" 不存在` };
  return { ok: true, id };
}

/** 统一分隔符与空白，容忍 "收藏夹栏 > 开发" 这类写法 */
export function normalizePath(input: string): string {
  return input
    .split('>')
    .map((s) => s.trim())
    .filter(Boolean)
    .join('/')
    .replace(/\/+/g, '/')
    .trim();
}

/** 浏览器根文件夹名：体系顶层分类挂在它们下面，判断"在不在体系内"时要剥掉 */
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

/** 取"体系顶层"那一段：跳过可选的浏览器根夹前缀 */
export function taxonomyTop(path: string): string {
  const parts = path
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length > 1 && ROOT_FOLDER_TITLES.has(parts[0])) return parts[1];
  return parts[0] ?? '';
}

/** 判断 nodeId 是否为 folderId 的子孙（用于拒绝把文件夹移进自己的子树） */
export function isDescendant(index: BookmarkIndex, nodeId: string, folderId: string): boolean {
  let cursor = index.byId.get(nodeId);
  let guard = 0;
  while (cursor && cursor.parentId && guard++ < 10_000) {
    if (cursor.parentId === folderId) return true;
    cursor = index.byId.get(cursor.parentId);
  }
  return false;
}
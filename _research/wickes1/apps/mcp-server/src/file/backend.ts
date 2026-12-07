/**
 * 文件后端 —— 与扩展同构的"浏览器书签原语"，只是状态存在导出的 HTML 里。
 *
 * 关键设计：
 *  1. 计划/撤销引擎一行不改。它在等一个 `call(name, args)` 的原语通道，
 *     扩展那条通道走原生消息，这里换成内存树 + 落盘 HTML。
 *  2. 写回是"整文件重写 + 原子替换"：先写 `<output>.tmp` 再 rename，
 *     任何时刻中断都不会留下半个 HTML。
 *  3. 输入文件只读。工作副本（--out）才是被改的那个，原始导出永远不动。
 *  4. 状态目录 `<output>.bmstate/` 存三样东西：节点表 + id（state.json）、
 *     待应用计划与撤销栈（由 plan/store.ts 写）、以及改动前的自动备份（backup/）。
 *     id 必须持久化：计划里的 move/delete 都按 id 寻址，重算 id 会让撤销失效。
 *
 * 为什么不用浏览器导出的 id：导出格式里根本没有 id，只有标题/URL/顺序。
 * 所以 id 是我们自己发的，根文件夹照 Chrome 习惯用 1..N，其余用 n* 前缀。
 */
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import type { ToolCallResponse } from '../types.js';
import { countNodes, parseNetscapeHtml, renderNetscapeHtml, type RawNode } from './html.js';

/** 根容器（虚拟节点）：树形读取时作为唯一顶层，不落盘、不渲染 */
export const ROOT_CONTAINER_ID = '0';

export interface FlatNode {
  id: string;
  parentId: string;
  index: number;
  title: string;
  url?: string;
  dateAdded?: number;
  lastModified?: number;
  toolbar?: boolean;
}

interface FileState {
  version: 1;
  input: string;
  output: string;
  nextId: number;
  /** 上次写出的 HTML 指纹；用于发现"有人手改了工作副本" */
  htmlDigest: string;
  nodes: FlatNode[];
}

export interface FileBackendOptions {
  /** 浏览器导出的 HTML（只读） */
  input: string;
  /** 工作副本；所有变更写在它上面 */
  output: string;
  /** 状态目录；plans/undo 也落在这里（通过 plan/store 的 CBM_STORE_DIR） */
  stateDir: string;
}

export interface FileBackendStatus {
  mode: 'file';
  input: string;
  output: string;
  stateDir: string;
  bookmarks: number;
  folders: number;
  digest: string;
  externallyModified: boolean;
}

const BACKUP_KEEP = 5;

function sha1(text: string): string {
  return createHash('sha1').update(text).digest('hex');
}

function ok(data: unknown): ToolCallResponse {
  return { status: 'success', data };
}

function fail(error: string, code?: string): ToolCallResponse {
  return code ? { status: 'error', error, code } : { status: 'error', error };
}

type Args = Record<string, unknown>;

export class FileBackend {
  private readonly opts: FileBackendOptions;
  private nodes = new Map<string, FlatNode>();
  private nextId = 1;
  /** 本次启动时是否因外部改动而重新导入（重新导入会作废旧 id） */
  private reimported = false;

  constructor(opts: FileBackendOptions) {
    this.opts = opts;
    mkdirSync(opts.stateDir, { recursive: true });
    mkdirSync(dirname(opts.output), { recursive: true });
    // 先备份再装载：外部改过工作副本时，load 会直接用它的内容重建，
    // 备份必须发生在那之前，否则会备份成重建后的版本。
    this.backupBeforeSession();
    this.load();
  }

  // ---------------- 装载 / 落盘 ----------------

  private get stateFile(): string {
    return join(this.opts.stateDir, 'state.json');
  }

  private load(): void {
    if (existsSync(this.stateFile)) {
      try {
        const state = JSON.parse(readFileSync(this.stateFile, 'utf-8')) as FileState;
        if (
          state.version === 1 &&
          state.input === this.opts.input &&
          typeof state.nextId === 'number' &&
          Array.isArray(state.nodes)
        ) {
          const onDisk = existsSync(this.opts.output) ? readFileSync(this.opts.output, 'utf-8') : null;
          if (onDisk !== null && sha1(onDisk) === state.htmlDigest) {
            this.nodes = new Map(state.nodes.map((n) => [n.id, n]));
            this.nextId = state.nextId;
            return;
          }
        }
      } catch {
        // 状态文件坏了就当没有，下面按 HTML 重新导入
      }
    }

    const source = existsSync(this.opts.output) ? this.opts.output : this.opts.input;
    if (!existsSync(source)) {
      throw new Error(`找不到书签 HTML：${source}`);
    }
    this.importFromHtml(readFileSync(source, 'utf-8'));
    this.reimported = existsSync(this.stateFile);
    if (this.reimported) {
      // 旧 plan/undo 里的 id 已经对不上这棵树，留着比删掉更危险
      rmSync(join(this.opts.stateDir, 'plans'), { recursive: true, force: true });
      rmSync(join(this.opts.stateDir, 'undo.json'), { force: true });
    }
    this.persist();
  }

  private importFromHtml(html: string): void {
    const roots = parseNetscapeHtml(html);
    this.nodes.clear();
    this.nextId = 1;

    const importNode = (raw: RawNode, parentId: string, index: number, id: string): void => {
      const node: FlatNode = { id, parentId, index, title: raw.title };
      if (raw.url !== undefined) node.url = raw.url;
      if (raw.dateAdded !== undefined) node.dateAdded = raw.dateAdded;
      if (raw.lastModified !== undefined) node.lastModified = raw.lastModified;
      if (raw.toolbar) node.toolbar = true;
      this.nodes.set(id, node);
      (raw.children ?? []).forEach((child, i) => importNode(child, id, i, this.newId()));
    };

    roots.forEach((raw, i) => importNode(raw, ROOT_CONTAINER_ID, i, String(i + 1)));
  }

  /** 改动前的自动备份：同一会话只留一份，且与现有备份重复就不写 */
  private backupBeforeSession(): void {
    if (!existsSync(this.opts.output)) return;
    const dir = join(this.opts.stateDir, 'backup');
    mkdirSync(dir, { recursive: true });
    const current = readFileSync(this.opts.output, 'utf-8');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const file = join(dir, `${stamp}.html`);
    const backups = readdirSync(dir).filter((f) => f.endsWith('.html')).sort();
    const last = backups[backups.length - 1];
    if (last && readFileSync(join(dir, last), 'utf-8') === current) return;
    writeFileSync(file, current, 'utf-8');
    const keep = [...backups, `${stamp}.html`].sort().slice(-BACKUP_KEEP);
    for (const old of backups) if (!keep.includes(old)) rmSync(join(dir, old), { force: true });
  }

  private newId(): string {
    const id = `n${this.nextId++}`;
    return id;
  }

  /** 当前树的快照（渲染用） */
  private roots(): RawNode[] {
    const build = (parentId: string): RawNode[] =>
      this.childrenOf(parentId).map((node) => {
        const raw: RawNode = { title: node.title };
        if (node.url !== undefined) raw.url = node.url;
        if (node.dateAdded !== undefined) raw.dateAdded = node.dateAdded;
        if (node.lastModified !== undefined) raw.lastModified = node.lastModified;
        if (node.toolbar) raw.toolbar = true;
        const children = build(node.id);
        if (children.length > 0 || node.url === undefined) raw.children = children;
        return raw;
      });
    return build(ROOT_CONTAINER_ID);
  }

  private persist(): void {
    const html = renderNetscapeHtml(this.roots());
    const tmp = `${this.opts.output}.tmp`;
    writeFileSync(tmp, html, 'utf-8');
    renameSync(tmp, this.opts.output);

    const state: FileState = {
      version: 1,
      input: this.opts.input,
      output: this.opts.output,
      nextId: this.nextId,
      htmlDigest: sha1(html),
      nodes: [...this.nodes.values()],
    };
    const stateTmp = `${this.stateFile}.tmp`;
    writeFileSync(stateTmp, JSON.stringify(state, null, 2), 'utf-8');
    renameSync(stateTmp, this.stateFile);
  }

  // ---------------- 树查询 ----------------

  private childrenOf(parentId: string): FlatNode[] {
    return [...this.nodes.values()].filter((n) => n.parentId === parentId).sort((a, b) => a.index - b.index);
  }

  private reindex(parentId: string): void {
    this.childrenOf(parentId).forEach((node, i) => {
      node.index = i;
    });
  }

  private isDescendant(nodeId: string, ancestorId: string): boolean {
    let cursor = this.nodes.get(nodeId);
    let guard = 0;
    while (cursor && cursor.parentId !== ROOT_CONTAINER_ID && guard++ < 10_000) {
      if (cursor.parentId === ancestorId) return true;
      cursor = this.nodes.get(cursor.parentId);
    }
    return false;
  }

  private folderPath(folderId: string): string {
    const parts: string[] = [];
    let cursor = this.nodes.get(folderId);
    let guard = 0;
    while (cursor && cursor.id !== ROOT_CONTAINER_ID && guard++ < 10_000) {
      parts.unshift(cursor.title);
      cursor = this.nodes.get(cursor.parentId);
    }
    return parts.join(' > ');
  }

  private toTreeNode(node: FlatNode, depthLimit: number | undefined, depth: number): Record<string, unknown> {
    const out: Record<string, unknown> = {
      id: node.id,
      title: node.title,
      parentId: node.parentId,
      index: node.index,
    };
    if (node.url !== undefined) out.url = node.url;
    if (node.dateAdded !== undefined) out.dateAdded = node.dateAdded;
    if (node.url === undefined) {
      const children = this.childrenOf(node.id);
      if (depthLimit !== undefined && depth >= depthLimit) {
        out.childCount = children.length;
      } else {
        out.children = children.map((child) => this.toTreeNode(child, depthLimit, depth + 1));
      }
    }
    return out;
  }

  private treeFor(folderId: string, depthLimit: number | undefined, depth = 0): Record<string, unknown> | null {
    if (folderId === ROOT_CONTAINER_ID) {
      const children = this.childrenOf(ROOT_CONTAINER_ID);
      return {
        id: ROOT_CONTAINER_ID,
        title: '',
        index: 0,
        children: children.map((c) => this.toTreeNode(c, depthLimit, depth + 1)),
      };
    }
    const node = this.nodes.get(folderId);
    return node ? this.toTreeNode(node, depthLimit, depth) : null;
  }

  private enrich(node: FlatNode): Record<string, unknown> {
    const out: Record<string, unknown> = {
      id: node.id,
      title: node.title,
      type: node.url === undefined ? 'folder' : 'bookmark',
      parentId: node.parentId,
      index: node.index,
      folderPath: node.id === ROOT_CONTAINER_ID ? '' : this.folderPath(node.parentId),
    };
    if (node.url !== undefined) out.url = node.url;
    if (node.dateAdded !== undefined) out.dateAdded = node.dateAdded;
    return out;
  }

  private resolveFolderPath(path: string): string | null {
    const parts = path
      .split(/[>/]/)
      .map((p) => p.trim())
      .filter(Boolean);
    let current = ROOT_CONTAINER_ID;
    for (const part of parts) {
      const match = this.childrenOf(current).find((n) => n.url === undefined && n.title === part);
      if (!match) return null;
      current = match.id;
    }
    return current;
  }

  // ---------------- 原语（与扩展同名同语义） ----------------

  readonly call = async (name: string, args: Args): Promise<ToolCallResponse> => {
    try {
      switch (name) {
        case 'bookmark_get_tree':
          return this.getTree(args);
        case 'bookmark_list':
          return this.list(args);
        case 'bookmark_search':
          return this.search(args);
        case 'bookmark_get':
          return this.get(args);
        case 'bookmark_count':
          return this.count(args);
        case 'bookmark_find_duplicates':
          return this.findDuplicates(args);
        case 'bookmark_export_html':
          return this.exportHtml(args);
        case 'bookmark_create':
          return this.create(args);
        case 'bookmark_move':
          return this.move(args);
        case 'bookmark_update':
          return this.update(args);
        case 'bookmark_delete':
          return this.delete(args);
        case 'bookmark_delete_folder':
          return this.deleteFolder(args);
        case 'bookmark_locks_get':
          // 文件模式没有冻结区（没有扩展侧存储）；计划守卫会把它当作"无冻结"
          return ok({ locks: [], note: '文件模式不支持冻结区' });
        case 'bookmark_migration_proposals':
          return this.migrationProposals(args);
        default:
          return fail(`文件模式不支持这个原语：${name}`, 'UNSUPPORTED');
      }
    } catch (err) {
      return fail((err as Error).message, 'FILE_BACKEND_ERROR');
    }
  };

  private getTree(args: Args): ToolCallResponse {
    const folderId = typeof args.folder_id === 'string' ? args.folder_id : undefined;
    const depthArg = args.depth;
    const depthLimit = depthArg === 0 ? undefined : typeof depthArg === 'number' ? depthArg : 2;
    const target = folderId ?? ROOT_CONTAINER_ID;
    const tree = this.treeFor(target, depthLimit);
    if (tree === null) return fail(`文件夹不存在：${target}`, 'NOT_FOUND');
    return ok([tree]);
  }

  private list(args: Args): ToolCallResponse {
    const folderId = typeof args.folder_id === 'string' && args.folder_id ? args.folder_id : ROOT_CONTAINER_ID;
    const limit = Math.max(0, typeof args.limit === 'number' ? args.limit : 100);
    const offset = Math.max(0, typeof args.offset === 'number' ? args.offset : 0);
    const node = folderId === ROOT_CONTAINER_ID ? { url: undefined } : this.nodes.get(folderId);
    if (!node) return fail(`文件夹不存在：${folderId}`, 'NOT_FOUND');
    if (node.url !== undefined) return fail(`${folderId} 是书签不是文件夹`, 'NOT_FOLDER');
    const children = this.childrenOf(folderId);
    const sliced = children.slice(offset, offset + limit);
    return ok({
      items: sliced.map((c) => this.enrich(c)),
      total: children.length,
      hasMore: offset + limit < children.length,
    });
  }

  private search(args: Args): ToolCallResponse {
    const query = String(args.query ?? '').trim();
    if (!query) return fail('query 不能为空', 'BAD_ARGS');
    const limit = Math.max(1, typeof args.limit === 'number' ? args.limit : 50);

    let scope: string | null = ROOT_CONTAINER_ID;
    const folderId = typeof args.folder_id === 'string' ? args.folder_id : undefined;
    const folderPath = typeof args.folder_path === 'string' ? args.folder_path : undefined;
    if (folderId) {
      if (folderId !== ROOT_CONTAINER_ID && !this.nodes.has(folderId)) {
        return fail(`文件夹不存在：${folderId}`, 'NOT_FOUND');
      }
      scope = folderId;
    } else if (folderPath) {
      scope = this.resolveFolderPath(folderPath);
      if (scope === null) return fail(`文件夹不存在：${folderPath}`, 'NOT_FOUND');
    }

    const needle = query.toLowerCase();
    const hits = [...this.nodes.values()]
      .filter((n) => n.title.toLowerCase().includes(needle) || (n.url ?? '').toLowerCase().includes(needle))
      .filter((n) => scope === ROOT_CONTAINER_ID || n.id === scope || this.isDescendant(n.id, scope as string))
      .sort((a, b) => a.title.localeCompare(b.title));
    const sliced = hits.slice(0, limit);
    return ok({ items: sliced.map((n) => this.enrich(n)), total: hits.length, returned: sliced.length });
  }

  private get(args: Args): ToolCallResponse {
    const id = String(args.id ?? '');
    const node = this.nodes.get(id);
    if (!node) return fail(`书签不存在：${id}`, 'NOT_FOUND');
    return ok(this.enrich(node));
  }

  private count(args: Args): ToolCallResponse {
    const folderId = typeof args.folder_id === 'string' && args.folder_id ? args.folder_id : undefined;
    if (folderId && !this.nodes.has(folderId)) return fail(`文件夹不存在：${folderId}`, 'NOT_FOUND');
    let bookmarks = 0;
    let folders = 0;
    if (!folderId) {
      const roots = this.roots();
      const stats = countNodes(roots);
      bookmarks = stats.bookmarks;
      folders = stats.folders;
    } else {
      const walk = (parentId: string): void => {
        for (const child of this.childrenOf(parentId)) {
          if (child.url === undefined) {
            folders++;
            walk(child.id);
          } else {
            bookmarks++;
          }
        }
      };
      walk(folderId);
    }
    return ok({ total: bookmarks + folders, folders, bookmarks });
  }

  private findDuplicates(args: Args): ToolCallResponse {
    const folderId = typeof args.folder_id === 'string' && args.folder_id ? args.folder_id : undefined;
    if (folderId && !this.nodes.has(folderId)) return fail(`文件夹不存在：${folderId}`, 'NOT_FOUND');
    const limit = Math.max(1, typeof args.limit === 'number' ? args.limit : 50);

    const inScope = (node: FlatNode): boolean =>
      !folderId || node.id === folderId || this.isDescendant(node.id, folderId);

    const groups = new Map<string, FlatNode[]>();
    for (const node of this.nodes.values()) {
      if (node.url === undefined || !inScope(node)) continue;
      const list = groups.get(node.url) ?? [];
      list.push(node);
      groups.set(node.url, list);
    }
    const duplicates = [...groups.entries()]
      .filter(([, list]) => list.length > 1)
      .map(([url, list]) => ({ url, count: list.length, bookmarks: list.map((n) => this.enrich(n)) }));
    return ok({
      duplicateGroups: duplicates.length,
      totalDuplicates: duplicates.reduce((sum, d) => sum + d.count - 1, 0),
      groups: duplicates.slice(0, limit),
      truncated: duplicates.length > limit,
    });
  }

  /**
   * 导出当前树。默认**不返回 HTML 正文**（可能非常大）：
   * 文件模式下工作副本本身就是导出结果，正文只在 include_html:true 时给出。
   */
  private exportHtml(args: Args): ToolCallResponse {
    const html = renderNetscapeHtml(this.roots());
    const data: Record<string, unknown> = {
      output: this.opts.output,
      size: Buffer.byteLength(html, 'utf-8'),
      digest: sha1(html),
      hint: '工作副本已是这份 HTML；需要正文时重试并传 include_html:true。',
    };
    if (args.include_html === true) data.html = html;
    return ok(data);
  }

  // ---------- 写入原语（只被计划执行器调用，不直接暴露成工具） ----------

  private insert(parentId: string, node: FlatNode): void {
    this.nodes.set(node.id, node);
    this.reindex(parentId);
  }

  private create(args: Args): ToolCallResponse {
    const parentId = String(args.parent_id ?? '');
    const title = String(args.title ?? '');
    const url = typeof args.url === 'string' && args.url.length > 0 ? args.url : undefined;
    const parent = this.nodes.get(parentId);
    if (!parent) return fail(`父级不存在：${parentId}`, 'NOT_FOUND');
    if (parent.url !== undefined) return fail(`父级 ${parentId} 是书签不是文件夹`, 'NOT_FOLDER');

    const siblings = this.childrenOf(parentId);
    const rawIndex = typeof args.index === 'number' ? args.index : siblings.length;
    const index = Math.min(Math.max(0, rawIndex), siblings.length);

    const node: FlatNode = {
      id: this.newId(),
      parentId,
      index: siblings.length,
      title,
      dateAdded: Date.now(),
    };
    if (url !== undefined) node.url = url;
    this.nodes.set(node.id, node);
    // 插到指定位置：后面的兄弟顺移
    for (const sibling of siblings) if (sibling.index >= index) sibling.index++;
    node.index = index;
    this.reindex(parentId);
    this.persist();
    return ok(this.enrich(node));
  }

  private move(args: Args): ToolCallResponse {
    const id = String(args.id ?? '');
    const parentId = String(args.parent_id ?? '');
    const node = this.nodes.get(id);
    if (!node) return fail(`节点不存在：${id}`, 'NOT_FOUND');
    if (node.parentId === ROOT_CONTAINER_ID) return fail(`${node.title} 是根文件夹，不能移动`, 'PROTECTED');
    const parent = this.nodes.get(parentId);
    if (!parent) return fail(`父级不存在：${parentId}`, 'NOT_FOUND');
    if (parent.url !== undefined) return fail(`父级 ${parentId} 是书签不是文件夹`, 'NOT_FOLDER');
    if (parentId === id || this.isDescendant(parentId, id)) {
      return fail(`不能把 ${node.title} 移进它自己或它的子孙`, 'CYCLE');
    }

    const oldParent = node.parentId;
    for (const sibling of this.childrenOf(oldParent)) if (sibling.index > node.index) sibling.index--;
    this.reindex(oldParent);

    // 同一父级内移动时，node 自己也算在 childrenOf 里，必须排除掉再算位置
    const siblings = this.childrenOf(parentId).filter((s) => s.id !== id);
    const rawIndex = typeof args.index === 'number' ? args.index : siblings.length;
    const index = Math.min(Math.max(0, rawIndex), siblings.length);
    node.parentId = parentId;
    for (const sibling of siblings) if (sibling.index >= index) sibling.index++;
    node.index = index;
    this.reindex(parentId);

    this.persist();
    return ok(this.enrich(node));
  }

  private update(args: Args): ToolCallResponse {
    const id = String(args.id ?? '');
    const node = this.nodes.get(id);
    if (!node) return fail(`节点不存在：${id}`, 'NOT_FOUND');
    if (node.parentId === ROOT_CONTAINER_ID) return fail(`${node.title} 是根文件夹，不能改写`, 'PROTECTED');
    if (typeof args.title === 'string') node.title = args.title;
    if (typeof args.url === 'string') {
      if (node.url === undefined) return fail(`文件夹 ${node.title} 没有 url 可改`, 'IS_FOLDER');
      node.url = args.url;
    }
    this.persist();
    return ok(this.enrich(node));
  }

  private delete(args: Args): ToolCallResponse {
    const id = String(args.id ?? '');
    const node = this.nodes.get(id);
    if (!node) return fail(`节点不存在：${id}`, 'NOT_FOUND');
    if (node.parentId === ROOT_CONTAINER_ID) return fail(`${node.title} 是根文件夹，不能删除`, 'PROTECTED');
    if (node.url === undefined) {
      // 与 chrome.bookmarks.remove 一致：只允许删空文件夹。
      // 撤销"本计划里新建的夹"走的就是这条路径（先移走内容，再删空夹）。
      const children = this.childrenOf(id);
      if (children.length > 0) {
        return fail(`${node.title} 是文件夹，请用 bookmark_delete_folder`, 'IS_FOLDER');
      }
    }
    this.nodes.delete(id);
    this.reindex(node.parentId);
    this.persist();
    return ok({ removed: true });
  }

  private deleteFolder(args: Args): ToolCallResponse {
    const id = String(args.id ?? '');
    const node = this.nodes.get(id);
    if (!node) return fail(`节点不存在：${id}`, 'NOT_FOUND');
    if (node.parentId === ROOT_CONTAINER_ID) return fail(`${node.title} 是根文件夹，不能删除`, 'PROTECTED');
    if (node.url !== undefined) return fail(`${node.title} 是书签不是文件夹`, 'NOT_FOLDER');

    const removed: string[] = [];
    const walk = (folderId: string): void => {
      for (const child of this.childrenOf(folderId)) {
        removed.push(child.id);
        if (child.url === undefined) walk(child.id);
        this.nodes.delete(child.id);
      }
    };
    walk(id);
    this.nodes.delete(id);
    this.reindex(node.parentId);
    this.persist();
    return ok({ removed: removed.length + 1, ids: removed });
  }

  /**
   * 迁移建议：文件模式没有规则引擎，所以"规则命中"恒为 0，
   * 全部书签作为 unmatched 交给兜底分类。行为可预测，且同样走计划、可撤销。
   */
  private migrationProposals(args: Args): ToolCallResponse {
    const limit = Math.min(Math.max(1, typeof args.limit === 'number' ? args.limit : 1000), 2000);
    const bookmarks = [...this.nodes.values()]
      .filter((n) => n.url !== undefined)
      .sort((a, b) => a.title.localeCompare(b.title));
    const unmatched = bookmarks.map((n) => ({ id: n.id, title: n.title, from: this.folderPath(n.parentId) }));
    return ok({
      scanned: bookmarks.length,
      inside_taxonomy: 0,
      matched_count: 0,
      unmatched_count: unmatched.length,
      matched: [],
      unmatched: unmatched.slice(0, limit),
      truncated: unmatched.length > limit,
      rules_count: 0,
      note: '文件模式没有规则引擎：规则命中为 0，全部按兜底分类处理。',
    });
  }

  // ---------------- 状态 ----------------

  status(): FileBackendStatus {
    const stats = countNodes(this.roots());
    const onDisk = existsSync(this.opts.output)
      ? sha1(readFileSync(this.opts.output, 'utf-8'))
      : null;
    const expected = sha1(renderNetscapeHtml(this.roots()));
    return {
      mode: 'file',
      input: this.opts.input,
      output: this.opts.output,
      stateDir: this.opts.stateDir,
      bookmarks: stats.bookmarks,
      folders: stats.folders,
      digest: expected,
      externallyModified: onDisk !== expected || this.reimported,
    };
  }

  /** 仅供测试/诊断：当前节点数 */
  size(): number {
    return this.nodes.size;
  }
}
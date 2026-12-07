/**
 * 冻结区（locked）：被标记的文件夹及其整棵子树，agent 永远不动。
 *
 * 为什么存在：有些文件夹是用户手工维护的（工作资料、收藏夹栏本身），
 * 不希望 agent 整理时顺手带走。标记本身是元数据，存在 chrome.storage。
 *
 * 注意：这里是**读/写标记**，不是改书签。真正的拦截在计划校验里
 * （plan/guards.ts），因为只有计划通道能写书签。
 */
import type { ToolCallResponse } from '@chromium-bookmarks-mcp/shared';

const K_LOCKS = 'locks';

interface LockRecord {
  id: string;
  at: string;
  note?: string;
}

async function readLocks(): Promise<LockRecord[]> {
  try {
    const got = await chrome.storage.local.get(K_LOCKS);
    const value = got?.[K_LOCKS];
    if (!Array.isArray(value)) return [];
    return value.filter((x): x is LockRecord => Boolean(x) && typeof (x as LockRecord).id === 'string');
  } catch {
    return [];
  }
}

async function writeLocks(rows: LockRecord[]): Promise<void> {
  await chrome.storage.local.set({ [K_LOCKS]: rows });
}

/** 文件夹 id -> 路径（只走文件夹层） */
async function folderPaths(): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const tree = await chrome.bookmarks.getTree();
  const walk = (nodes: chrome.bookmarks.BookmarkTreeNode[], parentPath: string): void => {
    for (const node of nodes) {
      if (node.url) continue;
      const path = parentPath ? `${parentPath}/${node.title}` : (node.title ?? '');
      out.set(node.id, path);
      if (node.children?.length) walk(node.children, path);
    }
  };
  for (const root of tree) walk(root.children ?? [], '');
  return out;
}

export async function handleLocksGet(): Promise<ToolCallResponse> {
  const locks = await readLocks();
  if (locks.length === 0) return { status: 'success', data: { locks: [], note: '没有冻结区' } };

  const paths = await folderPaths();
  const alive = locks.filter((lock) => paths.has(lock.id));
  // 文件夹被删了：顺手清掉失效的标记，避免越积越多
  if (alive.length !== locks.length) await writeLocks(alive);

  return {
    status: 'success',
    data: {
      locks: alive.map((lock) => ({
        id: lock.id,
        path: paths.get(lock.id) ?? '',
        at: lock.at,
        note: lock.note ?? null,
      })),
      count: alive.length,
    },
  };
}

export async function handleSetLock(args: Record<string, unknown>): Promise<ToolCallResponse> {
  const folderId = String(args.folder_id ?? '').trim();
  const locked = args.locked !== false; // 缺省就是加锁
  const note = typeof args.note === 'string' && args.note.trim() ? args.note.trim() : undefined;

  if (!folderId || folderId === '0') {
    return { status: 'error', error: 'folder_id 不合法（根容器 0 不能加锁）', code: 'BAD_REQUEST' };
  }

  let node: chrome.bookmarks.BookmarkTreeNode | undefined;
  try {
    node = (await chrome.bookmarks.get(folderId))[0];
  } catch {
    node = undefined;
  }
  if (!node) return { status: 'error', error: `文件夹不存在：${folderId}`, code: 'NOT_FOUND' };
  if (node.url) return { status: 'error', error: `"${node.title}" 是书签不是文件夹`, code: 'NOT_FOLDER' };

  const locks = await readLocks();
  const existing = locks.find((l) => l.id === folderId);

  if (locked && !existing) {
    locks.push({ id: folderId, at: new Date().toISOString(), ...(note ? { note } : {}) });
  } else if (!locked && existing) {
    const index = locks.indexOf(existing);
    locks.splice(index, 1);
  }

  await writeLocks(locks);

  const paths = await folderPaths();
  return {
    status: 'success',
    data: {
      folder_id: folderId,
      title: node.title ?? '',
      path: paths.get(folderId) ?? '',
      locked,
      count: locks.length,
      note: locked
        ? '已冻结：此后任何计划只要碰到这棵子树都会被整批拒绝（撤销不受影响）。'
        : '已解冻。',
    },
  };
}
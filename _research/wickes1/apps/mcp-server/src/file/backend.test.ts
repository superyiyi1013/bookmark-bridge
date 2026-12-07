/**
 * 文件后端测试 —— 证明"计划原语"在 HTML 上真的按预期落地。
 *
 * 这里测的是原语层（create / move / update / delete / delete_folder + 落盘），
 * 计划工具那一层的端到端在 file-mode.test.ts。
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileBackend } from './backend.js';
import { parseNetscapeHtml } from './html.js';

const FIXTURE = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">
<TITLE>Bookmarks</TITLE>
<H1>Bookmarks</H1>
<DL><p>
    <DT><H3 ADD_DATE="1700000000">收藏夹栏</H3>
    <DL><p>
        <DT><H3 ADD_DATE="1700000100">开发</H3>
        <DL><p>
            <DT><A HREF="https://github.com/a" ADD_DATE="1700000300">仓库 A</A>
            <DT><A HREF="https://github.com/b" ADD_DATE="1700000301">仓库 B</A>
        </DL><p>
    </DL><p>
    <DT><H3 ADD_DATE="1700000500">其他收藏夹</H3>
    <DL><p>
        <DT><A HREF="https://example.com/x" ADD_DATE="1700000600">示例</A>
    </DL><p>
</DL><p>
`;

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'bm-file-'));
  const input = join(dir, 'in.html');
  const output = join(dir, 'out.html');
  const stateDir = join(dir, 'state');
  writeFileSync(input, FIXTURE, 'utf-8');
  const backend = new FileBackend({ input, output, stateDir });
  return { dir, input, output, stateDir, backend };
}

async function treeOf(backend: FileBackend): Promise<unknown> {
  const res = await backend.call('bookmark_get_tree', { depth: 0 });
  expect(res.status).toBe('success');
  return res.data;
}

describe('FileBackend 导入', () => {
  test('从空目录启动：生成工作副本、状态文件，计数与输入一致', () => {
    const { dir, output, stateDir, backend } = setup();
    try {
      const status = backend.status();
      expect(status.mode).toBe('file');
      expect(status.bookmarks).toBe(3);
      expect(status.folders).toBe(3); // 收藏夹栏 / 开发 / 其他收藏夹
      expect(existsSync(output)).toBe(true);
      expect(existsSync(join(stateDir, 'state.json'))).toBe(true);
      expect(backend.status().externallyModified).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('根文件夹拿到 1..N 的 id，与 Chrome 习惯一致', async () => {
    const { dir, backend } = setup();
    try {
      const tree = (await treeOf(backend)) as Array<{ children: Array<{ id: string; title: string }> }>;
      expect(tree[0]?.children.map((c) => [c.id, c.title])).toEqual([
        ['1', '收藏夹栏'],
        ['2', '其他收藏夹'],
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('FileBackend 原语', () => {
  test('create 建夹与书签，落盘后重新装载 id 不变', async () => {
    const { dir, input, output, stateDir, backend } = setup();
    try {
      const mk = await backend.call('bookmark_create', { parent_id: '1', title: 'AI' });
      expect(mk.status).toBe('success');
      const folderId = (mk.data as { id: string }).id;

      const add = await backend.call('bookmark_create', {
        parent_id: folderId,
        title: 'DeepSeek',
        url: 'https://deepseek.com',
      });
      expect(add.status).toBe('success');

      const html = readFileSync(output, 'utf-8');
      expect(html).toContain('>AI</H3>');
      expect(html).toContain('HREF="https://deepseek.com"');

      // 重新装载：状态与 HTML 一致时沿用原 id
      const reopened = new FileBackend({ input, output, stateDir });
      const listed = await reopened.call('bookmark_list', { folder_id: folderId });
      expect(listed.status).toBe('success');
      expect((listed.data as { items: Array<{ title: string }> }).items.map((i) => i.title)).toEqual(['DeepSeek']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('move 带 index：插到指定位置，兄弟顺序跟着变', async () => {
    const { dir, backend } = setup();
    try {
      // 把 其他收藏夹/示例（n4）移到 收藏夹栏 的第 0 位（开发夹之前）
      const moved = await backend.call('bookmark_move', { id: 'n4', parent_id: '1', index: 0 });
      expect(moved.status).toBe('success');
      const listed = await backend.call('bookmark_list', { folder_id: '1' });
      const titles = (listed.data as { items: Array<{ title: string }> }).items.map((i) => i.title);
      expect(titles).toEqual(['示例', '开发']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('update 改标题与 URL；delete 删书签；delete_folder 递归删子树', async () => {
    const { dir, backend } = setup();
    try {
      // n1=开发夹, n2=仓库A, n3=仓库B, n4=示例
      const upd = await backend.call('bookmark_update', { id: 'n2', title: '仓库 A（改）' });
      expect((upd.data as { title: string }).title).toBe('仓库 A（改）');

      const del = await backend.call('bookmark_delete', { id: 'n3' });
      expect(del.status).toBe('success');

      // 删掉整个"开发"夹（含剩余书签）
      const delFolder = await backend.call('bookmark_delete_folder', { id: 'n1' });
      expect(delFolder.status).toBe('success');

      const status = backend.status();
      expect(status.bookmarks).toBe(1); // 只剩 其他收藏夹/示例
      const html = readFileSync(`${dir}/out.html`, 'utf-8');
      expect(html).not.toContain('仓库 A（改）');
      expect(html).not.toContain('>开发</H3>');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('保护根文件夹：不能移动/删除', async () => {
    const { dir, backend } = setup();
    try {
      expect((await backend.call('bookmark_move', { id: '1', parent_id: '2' })).status).toBe('error');
      expect((await backend.call('bookmark_delete_folder', { id: '2' })).status).toBe('error');
      expect((await backend.call('bookmark_update', { id: '1', title: 'x' })).status).toBe('error');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('不能把文件夹移进自己的子孙', async () => {
    const { dir, backend } = setup();
    try {
      const res = await backend.call('bookmark_move', { id: 'n1', parent_id: 'n1' });
      expect(res.status).toBe('error');
      expect((res as { code?: string }).code).toBe('CYCLE');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('find_duplicates 有界：limit 截断并标记 truncated', async () => {
    const { dir, backend } = setup();
    try {
      await backend.call('bookmark_create', { parent_id: '1', title: 'd1', url: 'https://dup.test/a' });
      await backend.call('bookmark_create', { parent_id: '1', title: 'd2', url: 'https://dup.test/a' });
      const one = await backend.call('bookmark_find_duplicates', { limit: 1 });
      expect(one.data).toMatchObject({ duplicateGroups: 1, totalDuplicates: 1, truncated: false });

      await backend.call('bookmark_create', { parent_id: '1', title: 'd3', url: 'https://dup.test/b' });
      await backend.call('bookmark_create', { parent_id: '2', title: 'd4', url: 'https://dup.test/b' });
      const two = await backend.call('bookmark_find_duplicates', { limit: 1 });
      expect(two.data).toMatchObject({ duplicateGroups: 2, totalDuplicates: 2, truncated: true });
      expect((two.data as { groups: unknown[] }).groups.length).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('FileBackend 外部改动与备份', () => {
  test('工作副本被外部改过：重新导入，旧计划/撤销被清空', async () => {
    const { dir, input, output, stateDir, backend } = setup();
    try {
      // 先留一份计划记录，模拟"有未应用的导入"
      writeFileSync(join(stateDir, 'undo.json'), JSON.stringify([{ id: 'u1' }]), 'utf-8');

      // 外部编辑：改掉一个标题
      const edited = readFileSync(output, 'utf-8').replace('>示例</A>', '>示例（外部改）</A>');
      writeFileSync(output, edited, 'utf-8');

      const reopened = new FileBackend({ input, output, stateDir });
      expect(reopened.status().externallyModified).toBe(true);
      const found = await reopened.call('bookmark_search', { query: '外部改' });
      expect((found.data as { total: number }).total).toBe(1);
      // 旧 id 已失效，撤销栈必须清空
      expect(existsSync(join(stateDir, 'undo.json'))).toBe(false);

      // 工作副本被重新渲染成规范格式
      expect(parseNetscapeHtml(readFileSync(output, 'utf-8')).length).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('装载时把改动前的副本放进 backup/，重复内容不重复写', () => {
    const { dir, output, stateDir } = setup();
    try {
      const backupDir = join(stateDir, 'backup');
      expect(existsSync(backupDir)).toBe(false); // 首次装载时还没有可备份的工作副本

      // 第二次装载（内容未变）：补一份"改动前"的副本
      const second = new FileBackend({ input: join(dir, 'in.html'), output, stateDir });
      expect(second.status().bookmarks).toBe(3);
      expect(readdirSync(backupDir).filter((f) => f.endsWith('.html')).length).toBe(1);

      // 第三次装载：内容仍一致 → 不重复写
      new FileBackend({ input: join(dir, 'in.html'), output, stateDir });
      expect(readdirSync(backupDir).filter((f) => f.endsWith('.html')).length).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
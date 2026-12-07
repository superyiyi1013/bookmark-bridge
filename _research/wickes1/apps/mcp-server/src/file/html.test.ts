/**
 * Netscape Bookmark HTML 的解析 / 渲染测试。
 *
 * 用合成的样例（不是用户真实书签），覆盖导出文件里实际出现过的写法：
 *  - 属性顺序、实体（&amp; / &#39;）、中文标题
 *  - 空文件夹（<DL><p></DL><p>）
 *  - PERSONAL_TOOLBAR_FOLDER / LAST_MODIFIED
 *  - 单引号与无引号属性（其它浏览器/手工编辑的方言）
 */
import { describe, expect, test } from 'bun:test';
import { countNodes, parseNetscapeHtml, renderNetscapeHtml, type RawNode } from './html.js';

const CHROME_STYLE = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<!-- This is an automatically generated file. -->
<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">
<TITLE>Bookmarks</TITLE>
<H1>Bookmarks</H1>
<DL><p>
    <DT><H3 ADD_DATE="1700000000" PERSONAL_TOOLBAR_FOLDER="true">收藏夹栏</H3>
    <DL><p>
        <DT><H3 ADD_DATE="1700000100" LAST_MODIFIED="1700000200">开发</H3>
        <DL><p>
            <DT><A HREF="https://github.com/a?x=1&amp;y=2" ADD_DATE="1700000300">A &amp; B &lt;c&gt; &quot;d&quot; &#39;e&#39;</A>
            <DT><H3 ADD_DATE="1700000400">空夹</H3>
            <DL><p>
            </DL><p>
        </DL><p>
    </DL><p>
    <DT><H3 ADD_DATE="1700000500">其他收藏夹</H3>
    <DL><p>
        <DT><A HREF="https://example.com/中文" ADD_DATE="1700000600">中文标题</A>
    </DL><p>
</DL><p>
`;

describe('parseNetscapeHtml', () => {
  test('认出两个根文件夹与嵌套结构', () => {
    const roots = parseNetscapeHtml(CHROME_STYLE);
    expect(roots.map((r) => r.title)).toEqual(['收藏夹栏', '其他收藏夹']);
    expect(roots[0]?.toolbar).toBe(true);
    expect(roots[1]?.toolbar).toBeUndefined();

    const dev = roots[0]?.children?.[0];
    expect(dev?.title).toBe('开发');
    expect(dev?.url).toBeUndefined();

    const link = dev?.children?.[0];
    expect(link?.url).toBe('https://github.com/a?x=1&y=2');
    // 实体全部还原
    expect(link?.title).toBe('A & B <c> "d" \'e\'');
    expect(link?.dateAdded).toBe(1700000300 * 1000);
  });

  test('空文件夹保留下来的同时不带 children', () => {
    const roots = parseNetscapeHtml(CHROME_STYLE);
    const empty = roots[0]?.children?.[0]?.children?.[1];
    expect(empty?.title).toBe('空夹');
    expect(empty?.children ?? []).toEqual([]);
  });

  test('LAST_MODIFIED 转成毫秒', () => {
    const roots = parseNetscapeHtml(CHROME_STYLE);
    expect(roots[0]?.children?.[0]?.lastModified).toBe(1700000200 * 1000);
  });

  test('容忍无引号与单引号属性', () => {
    const html = `<DL><p>
    <DT><H3>根</H3>
    <DL><p>
        <DT><A HREF=https://x.test/a ADD_DATE=1700000000>n</A>
        <DT><A HREF='https://y.test/b'>s</A>
    </DL><p>
</DL><p>`;
    const roots = parseNetscapeHtml(html);
    expect(roots[0]?.title).toBe('根');
    expect(roots[0]?.children?.[0]?.url).toBe('https://x.test/a');
    expect(roots[0]?.children?.[0]?.title).toBe('n');
    expect(roots[0]?.children?.[1]?.url).toBe('https://y.test/b');
  });

  test('没有 HREF 的锚点被跳过，不产生空节点', () => {
    const html = `<DL><p><DT><H3>根</H3><DL><p><DT><A>没有链接</A></DL><p></DL><p>`;
    const roots = parseNetscapeHtml(html);
    expect(roots[0]?.children ?? []).toEqual([]);
  });

  test('忽略 <DD> 描述与 <H1>/<TITLE>', () => {
    const html = `<TITLE>Bookmarks</TITLE><H1>Bookmarks</H1>
<DL><p><DT><H3>根</H3><DL><p>
<DT><A HREF="https://x.test">t</A>
<DD>这是一段描述，不属于标题
</DL><p></DL><p>`;
    const roots = parseNetscapeHtml(html);
    expect(roots[0]?.children?.[0]?.title).toBe('t');
  });
});

describe('renderNetscapeHtml', () => {
  test('解析 → 渲染 → 再解析，结构完全一致', () => {
    const first = parseNetscapeHtml(CHROME_STYLE);
    const second = parseNetscapeHtml(renderNetscapeHtml(first));
    expect(second).toEqual(first as RawNode[]);
  });

  test('特殊字符转义后不会破坏标签结构', () => {
    const roots: RawNode[] = [
      {
        title: 'A & <B> "C" \'D\'',
        children: [{ title: 'x & y', url: 'https://x.test/?a=1&b=2', dateAdded: 1700000000 * 1000 }],
      },
    ];
    const html = renderNetscapeHtml(roots);
    expect(html).toContain('&amp;');
    expect(html).not.toContain('A & <B>');
    expect(parseNetscapeHtml(html)).toEqual(roots);
  });

  test('空文件夹渲染成一对空 <DL>，能被再解析回来', () => {
    const roots: RawNode[] = [{ title: '根', children: [{ title: '空夹', children: [] }] }];
    const html = renderNetscapeHtml(roots);
    expect(html).toContain('<DL><p>\n        </DL><p>');
    const parsed = parseNetscapeHtml(html);
    expect(parsed[0]?.children?.[0]?.title).toBe('空夹');
    expect(parsed[0]?.children?.[0]?.url).toBeUndefined();
  });
});

describe('countNodes', () => {
  test('只数书签与文件夹，不计根容器', () => {
    const roots = parseNetscapeHtml(CHROME_STYLE);
    // 文件夹：收藏夹栏、开发、空夹、其他收藏夹 = 4；书签 2
    expect(countNodes(roots)).toEqual({ folders: 4, bookmarks: 2 });
  });
});
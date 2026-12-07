#!/usr/bin/env node
/**
 * 交接文档自检 —— 把「交接协议」从文档条文变成可执行检查。
 *
 * 用法：node scripts/handoff-check.mjs
 *
 * 检查四件事：
 *   1. 七节骨架齐不齐（缺一节就说明有人在自由发挥）
 *   2. 每节有没有超行数预算（超了就是没压缩）
 *   3. 有没有带日期（不给日期的快照等于没有）
 *   4. 有没有归档指针（不归档就不敢删，不敢删就会越来越长）
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = process.cwd();
const FILE = join(ROOT, 'HANDOFF.md');
const TOTAL_BUDGET = 130;

/** 骨架定义：key 用来匹配二级标题，budget 是正文行数上限 */
const SPEC = [
  { key: '位置', budget: 6, desc: '现在在哪、日期、上一版指针' },
  { key: '接手第一件事', budget: 18, desc: '三步内跑起来' },
  { key: '边界', budget: 22, desc: '能用 / 不能用 / 半成品' },
  { key: '坑', budget: 28, desc: '仍然有效的坑' },
  { key: '下一步', budget: 12, desc: '按优先级 ≤5 条' },
  { key: '规矩', budget: 8, desc: '不重复，指向 AGENTS.md' },
  { key: '指针', budget: 8, desc: '归档、证据、设计文档' },
];

const rows = [];
const add = (name, ok, detail) => rows.push({ name, ok, detail });

if (!existsSync(FILE)) {
  console.error('✗ 找不到 HANDOFF.md');
  process.exit(1);
}

const text = readFileSync(FILE, 'utf8');
const lines = text.split(/\r?\n/);

// 切分二级标题
const sections = [];
let current = null;
lines.forEach((line, i) => {
  const m = line.match(/^##\s+(.+?)\s*$/);
  if (m) {
    current = { title: m[1], start: i, end: lines.length };
    if (sections.length) sections[sections.length - 1].end = i;
    sections.push(current);
  }
});

// 1. 骨架
for (const spec of SPEC) {
  const hit = sections.find((s) => s.title.includes(spec.key));
  add(`骨架·${spec.key}`, Boolean(hit), hit ? `第 ${hit.start + 1} 行` : `缺少「${spec.key}」小节（应写：${spec.desc}）`);
}

// 2. 行数预算
for (const spec of SPEC) {
  const hit = sections.find((s) => s.title.includes(spec.key));
  if (!hit) continue;
  const body = lines.slice(hit.start + 1, hit.end).filter((l) => l.trim() !== '').length;
  add(`预算·${spec.key}`, body <= spec.budget, `${body} / ${spec.budget} 行${body > spec.budget ? ' ← 超了，删旧留结论' : ''}`);
}

// 3. 总长度
const contentLines = lines.filter((l) => l.trim() !== '').length;
add('总长度', contentLines <= TOTAL_BUDGET, `${contentLines} / ${TOTAL_BUDGET} 行`);

// 4. 日期
const dated = /\d{4}-\d{2}-\d{2}/.test(text);
add('带日期', dated, dated ? (text.match(/\d{4}-\d{2}-\d{2}/) ?? [''])[0] : '没有日期，快照无法判断新旧');

// 5. 归档指针
const hasArchive = /docs[/\\]handoff/i.test(text);
add('归档指针', hasArchive, hasArchive ? '已指向 docs/handoff/' : '缺归档指针：不归档就不敢删旧内容');

// 6. 指向 STATUS，避免进度回流进交接文档
const pointsStatus = /STATUS\.md/.test(text);
add('进度不回流', pointsStatus, pointsStatus ? '已指向 STATUS.md' : '没有指向 STATUS.md，进度可能又被抄回来了');

// 输出
console.log('\n交接文档自检\n');
for (const r of rows) console.log(`  ${r.ok ? '✓' : '✗'} ${r.name.padEnd(14, ' ')} ${r.detail}`);

const bad = rows.filter((r) => !r.ok);
console.log(
  bad.length === 0
    ? '\n结论：交接文档合格。'
    : `\n结论：${bad.length} 项不合格 → ${bad.map((b) => b.name).join('、')}\n按 docs/交接协议.md 第二节第 4 步重写后再交接。`,
);
process.exit(bad.length === 0 ? 0 : 1);
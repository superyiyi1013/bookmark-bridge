/**
 * 计划与撤销记录的持久化。
 *
 * 为什么落盘而不是放内存：MCP 客户端每次对话可能起一个新的 stdio 子进程，
 * 计划若只在内存里，agent 分两步提交（先建计划、再应用）时就会丢。
 * 落盘还带来一个好处：计划可以存下来给别人看、重放。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { Op, PlanInput, StoredPlan, UndoRecord } from './schema.js';

const BASE = join(homedir(), '.cache', 'chromium-bookmarks-mcp');

/**
 * 文件模式用：把计划/撤销栈放进该 HTML 自己的状态目录。
 * 不设则保持原行为（浏览器模式的全局 cache 目录）。
 */
let dirOverride: string | null = null;

export function setStoreDir(dir: string | null): void {
  dirOverride = dir;
}

function baseDir(): string {
  return dirOverride ?? process.env.CBM_STORE_DIR ?? BASE;
}

function planDir(): string {
  return join(baseDir(), 'plans');
}

function undoFile(): string {
  return join(baseDir(), 'undo.json');
}

/** 其它桥侧状态（标签 / 快照 / 审计 / 防抖）也放在同一个目录下 */
export function storeDir(): string {
  ensureDir(baseDir());
  return baseDir();
}

function ensureDir(dir: string): void {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
}

function newId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`;
}

// ---------- 计划 ----------

export function savePlan(input: PlanInput, baseDigest: string): StoredPlan {
  ensureDir(planDir());
  const plan: StoredPlan = {
    ...input,
    id: newId('p'),
    createdAt: new Date().toISOString(),
    baseDigest,
  };
  writeFileSync(join(planDir(), `${plan.id}.json`), JSON.stringify(plan, null, 2), 'utf-8');
  return plan;
}

export function loadPlan(id: string): StoredPlan | null {
  const file = join(planDir(), `${id}.json`);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf-8')) as StoredPlan;
  } catch {
    return null;
  }
}

export function listPlans(): StoredPlan[] {
  if (!existsSync(planDir())) return [];
  return readdirSync(planDir())
    .filter((f) => f.endsWith('.json'))
    .map((f) => {
      try {
        return JSON.parse(readFileSync(join(planDir(), f), 'utf-8')) as StoredPlan;
      } catch {
        return null;
      }
    })
    .filter((p): p is StoredPlan => p !== null)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function deletePlan(id: string): void {
  const file = join(planDir(), `${id}.json`);
  if (existsSync(file)) rmSync(file);
}

// ---------- 撤销栈 ----------

export function listUndo(): UndoRecord[] {
  if (!existsSync(undoFile())) return [];
  try {
    return JSON.parse(readFileSync(undoFile(), 'utf-8')) as UndoRecord[];
  } catch {
    return [];
  }
}

function writeUndo(records: UndoRecord[]): void {
  ensureDir(baseDir());
  writeFileSync(undoFile(), JSON.stringify(records.slice(0, 50), null, 2), 'utf-8');
}

export function pushUndo(record: Omit<UndoRecord, 'id' | 'createdAt' | 'appliedAt'>): UndoRecord {
  const full: UndoRecord = {
    ...record,
    id: newId('u'),
    createdAt: new Date().toISOString(),
    appliedAt: new Date().toISOString(),
  };
  writeUndo([full, ...listUndo()]);
  return full;
}

export function popUndo(id?: string): UndoRecord | null {
  const records = listUndo();
  if (records.length === 0) return null;
  const idx = id ? records.findIndex((r) => r.id === id) : 0;
  if (idx < 0) return null;
  const [record] = records.splice(idx, 1);
  writeUndo(records);
  return record;
}

export function peekUndo(): UndoRecord | null {
  return listUndo()[0] ?? null;
}

export function rererecordUndo(record: UndoRecord): void {
  writeUndo([record, ...listUndo()]);
}

// ---------- 移动历史（7 天防抖） ----------

const MOVE_HISTORY_FILE = () => join(baseDir(), 'move-history.json');
const MOVE_HISTORY_MAX = 5000;

interface MoveHistory {
  version: 1;
  moves: Record<string, string>; // id -> ISO
}

function readMoveHistory(): MoveHistory {
  const path = MOVE_HISTORY_FILE();
  if (!existsSync(path)) return { version: 1, moves: {} };
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as MoveHistory;
    if (!parsed || typeof parsed.moves !== 'object' || parsed.moves === null) return { version: 1, moves: {} };
    return { version: 1, moves: parsed.moves };
  } catch {
    return { version: 1, moves: {} };
  }
}

function writeMoveHistory(history: MoveHistory): void {
  ensureDir(baseDir());
  const entries = Object.entries(history.moves)
    .sort((a, b) => b[1].localeCompare(a[1]))
    .slice(0, MOVE_HISTORY_MAX);
  const path = MOVE_HISTORY_FILE();
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify({ version: 1, moves: Object.fromEntries(entries) }, null, 2), 'utf-8');
  renameSync(tmp, path);
}

export function readRecentMoves(): Map<string, string> {
  return new Map(Object.entries(readMoveHistory().moves));
}

export function recordMoves(ids: string[]): void {
  if (ids.length === 0) return;
  const history = readMoveHistory();
  const at = new Date().toISOString();
  for (const id of ids) history.moves[id] = at;
  writeMoveHistory(history);
}

/** 撤销时把这些节点从"最近移动"里移除：撤销后再动它们不该被防抖拦住 */
export function clearMoves(ids: string[]): void {
  if (ids.length === 0) return;
  const history = readMoveHistory();
  let changed = false;
  for (const id of ids) {
    if (history.moves[id] !== undefined) {
      delete history.moves[id];
      changed = true;
    }
  }
  if (changed) writeMoveHistory(history);
}

export type { Op };
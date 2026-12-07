/**
 * 审计日志 —— "谁在何时改了什么"。
 *
 * 隐私边界（AGENTS 规矩 4）：**不落完整 URL**，只落 host 与标题摘要。
 * 书签 URL 里常有 stok/token 之类的凭据，日志一旦持久化就有泄露面。
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { storeDir } from './store.js';

export type AuditAction = 'apply' | 'undo' | 'migrate' | 'snapshot_create' | 'snapshot_restore' | 'lock' | 'plan_discard';

export interface AuditEntry {
  at: string;
  action: AuditAction;
  plan_id?: string;
  note?: string;
  summary: string;
  items: number;
  /** 只记 host，不记完整 URL */
  hosts?: string[];
}

const MAX_ENTRIES = 500;

function file(): string {
  return join(storeDir(), 'audit.json');
}

export function listAudit(limit = 50): AuditEntry[] {
  const path = file();
  if (!existsSync(path)) return [];
  try {
    const rows = JSON.parse(readFileSync(path, 'utf-8')) as AuditEntry[];
    if (!Array.isArray(rows)) return [];
    return rows.slice(-Math.max(1, Math.min(limit, MAX_ENTRIES))).reverse();
  } catch {
    return [];
  }
}

export function appendAudit(entry: Omit<AuditEntry, 'at'> & { at?: string }): AuditEntry {
  const full: AuditEntry = { at: entry.at ?? new Date().toISOString(), ...entry };
  const rows = listAudit(MAX_ENTRIES).reverse();
  rows.push(full);
  const capped = rows.slice(-MAX_ENTRIES);
  const path = file();
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(capped, null, 2), 'utf-8');
  renameSync(tmp, path);
  return full;
}
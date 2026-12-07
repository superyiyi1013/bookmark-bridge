/**
 * 侧边栏 v2 的接线：预览 → 应用 / 计划历史 / 交给 AI。
 *
 * 本页没有任何直接改书签的代码：所有写入都经 background 的计划通道
 * （宿主侧计划引擎），撤销栈仍只有一份。
 */
const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

const dot = $('dot');
const statusText = $('status-text');
const statBookmarks = $('stat-bookmarks');
const statFolders = $('stat-folders');
const statInbox = $('stat-inbox');
const statUndo = $('stat-undo');

const organizeBtn = $<HTMLButtonElement>('organize-btn');
const refreshBtn = $<HTMLButtonElement>('refresh-btn');
const aiBtn = $<HTMLButtonElement>('ai-btn');

const previewPanel = $('preview-panel');
const previewSummary = $('preview-summary');
const previewChips = $('preview-chips');
const previewDiff = $<HTMLUListElement>('preview-diff');
const previewMore = $('preview-more');
const previewStats = $('preview-stats');
const previewGuard = $('preview-guard');
const allowWrap = $('allow-wrap');
const allowGuards = $<HTMLInputElement>('allow-guards');
const applyBtn = $<HTMLButtonElement>('apply-btn');
const cancelBtn = $<HTMLButtonElement>('cancel-btn');
const resultEl = $('result');

const pendingList = $<HTMLUListElement>('pending-list');
const undoList = $<HTMLUListElement>('undo-list');

interface Report {
  connected?: boolean;
  bookmarks?: number;
  folders?: number;
  inbox?: number;
  undoCount?: number;
  error?: string;
}

interface PreviewResult {
  ok?: boolean;
  text?: string;
  planId?: string;
  moved?: number;
  created?: number;
  diff?: Array<{ kind: string; title: string; from?: string; to?: string }>;
  diffTotal?: number;
  targets?: Array<{ path: string; count: number }>;
  stats?: { scanned: number; proposed: number; unmatched: number; inside: number };
  skipped?: Array<{ path: string; count: number; reason: string }>;
  guardError?: string;
}

let currentPlanId = '';

function showResult(text: string, kind: 'good' | 'bad' | 'plain' = 'plain'): void {
  if (!text) {
    resultEl.className = 'result';
    resultEl.textContent = '';
    return;
  }
  resultEl.textContent = text;
  resultEl.className = `result show${kind === 'good' ? ' good' : kind === 'bad' ? ' bad' : ''}`;
}

function hidePreview(): void {
  previewPanel.className = 'panel';
  currentPlanId = '';
  previewGuard.hidden = true;
  allowWrap.hidden = true;
  allowGuards.checked = false;
  applyBtn.hidden = false;
}

async function loadReport(): Promise<void> {
  try {
    const report = (await chrome.runtime.sendMessage({ type: 'organize-report' })) as Report | undefined;
    if (!report || report.error) {
      dot.className = 'dot';
      statusText.textContent = '读取失败';
      return;
    }
    dot.className = report.connected ? 'dot on' : 'dot';
    statusText.textContent = report.connected ? '已连接本地服务' : '未连接本地服务';
    statBookmarks.textContent = String(report.bookmarks ?? '—');
    statFolders.textContent = String(report.folders ?? '—');
    statInbox.textContent = String(report.inbox ?? '—');
    statUndo.textContent = String(report.undoCount ?? '—');
    organizeBtn.disabled = !report.connected;
    aiBtn.disabled = !report.connected;
  } catch {
    dot.className = 'dot';
    statusText.textContent = '读取失败';
  }
}

function renderPreview(p: PreviewResult): void {
  currentPlanId = p.planId ?? '';
  previewSummary.textContent = p.text ?? '';
  previewChips.textContent = '';
  for (const t of p.targets ?? []) {
    const chip = document.createElement('span');
    chip.className = 'chip';
    chip.textContent = `${t.path} · ${t.count}`;
    previewChips.appendChild(chip);
  }

  previewDiff.textContent = '';
  for (const row of p.diff ?? []) {
    const li = document.createElement('li');
    const title = document.createElement('div');
    title.textContent = `${row.kind === 'mkdir' ? '＋ 新建夹 ' : ''}${row.title}`;
    const to = document.createElement('div');
    to.className = 'to';
    to.textContent = row.kind === 'mkdir' ? (row.to ?? '') : `→ ${row.to ?? ''}`;
    li.append(title, to);
    previewDiff.appendChild(li);
  }

  const total = p.diffTotal ?? 0;
  const shown = (p.diff ?? []).length;
  if (total > shown) {
    previewMore.hidden = false;
    previewMore.textContent = `另有 ${total - shown} 条未展示（共 ${total} 条变更）`;
  } else if (total) {
    previewMore.hidden = false;
    previewMore.textContent = `共 ${total} 条变更`;
  } else {
    previewMore.hidden = true;
    previewMore.textContent = '';
  }

  const s = p.stats;
  if (s) {
    const skipped = (p.skipped ?? []).map((x) => `${x.path || '(空)'}×${x.count}`);
    previewStats.textContent =
      `扫描 ${s.scanned} · 命中 ${s.proposed} · 未命中 ${s.unmatched} · 已在体系内 ${s.inside}` +
      (skipped.length ? ` ｜ 跳过：${skipped.join('、')}` : '');
  }

  previewPanel.className = 'panel show';
  applyBtn.disabled = !p.planId;
  applyBtn.textContent = '应用';
}

async function previewOrganize(): Promise<void> {
  organizeBtn.disabled = true;
  organizeBtn.textContent = '正在生成预览…';
  showResult('正在扫描并按规则拼计划（不会写入）…');
  try {
    const out = (await chrome.runtime.sendMessage({
      type: 'organize-preview',
      allowGuards: allowGuards.checked,
    })) as PreviewResult | undefined;

    if (!out?.text) {
      showResult('预览没有返回结果', 'bad');
      return;
    }

    showResult('');
    renderPreview(out);

    if (!out.ok) {
      previewGuard.hidden = false;
      previewGuard.textContent = `${out.guardError ?? out.text}\n\n` +
        '如果是冻结区，只能先解冻；如果是计划校验问题，按提示调整后再试。';
      allowWrap.hidden = true;
      applyBtn.hidden = true;
    } else {
      previewGuard.hidden = true;
      allowWrap.hidden = true;
      applyBtn.hidden = false;
    }
  } catch {
    showResult('预览失败：后台没有响应', 'bad');
  } finally {
    organizeBtn.textContent = '一键整理（先预览）';
    organizeBtn.disabled = false;
  }
}

async function applyPlan(planId: string): Promise<void> {
  applyBtn.disabled = true;
  applyBtn.textContent = '应用中…';
  try {
    const out = (await chrome.runtime.sendMessage({ type: 'organize-apply', planId })) as
      | { ok?: boolean; text?: string }
      | undefined;
    showResult(out?.text ?? '应用没有返回结果', out?.ok ? 'good' : 'bad');
    if (out?.ok) hidePreview();
  } catch {
    showResult('应用失败：后台没有响应', 'bad');
  } finally {
    applyBtn.textContent = '应用';
    await loadReport();
    await loadHistory();
  }
}

interface PendingPlan { plan_id: string; note?: string | null; summary?: string; op_count?: number }
interface UndoEntry { undo_id: string; summary?: string; applied_at?: string }

function addActionRow(li: HTMLLIElement, label: string, onClick: () => void, danger = false): void {
  const ops = document.createElement('div');
  ops.className = 'ops';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.textContent = label;
  if (danger) btn.className = 'danger';
  btn.addEventListener('click', onClick);
  ops.appendChild(btn);
  li.appendChild(ops);
}

async function loadHistory(): Promise<void> {
  try {
    const out = (await chrome.runtime.sendMessage({ type: 'plan-list' })) as
      | { ok?: boolean; pending?: PendingPlan[]; undo?: UndoEntry[]; text?: string }
      | undefined;

    pendingList.textContent = '';
    undoList.textContent = '';

    if (!out?.ok) {
      const li = document.createElement('li');
      li.className = 'meta';
      li.textContent = out?.text ?? '读不到计划列表';
      pendingList.appendChild(li);
      undoList.appendChild(li.cloneNode(true));
      return;
    }

    if (!out.pending?.length) {
      const li = document.createElement('li');
      li.className = 'meta';
      li.textContent = '没有待应用的计划';
      pendingList.appendChild(li);
    } else {
      for (const p of out.pending.slice(0, 10)) {
        const li = document.createElement('li');
        const main = document.createElement('div');
        main.textContent = `${p.note || '(无备注)'} · ${p.summary ?? ''} · ${p.op_count ?? '?'} op`;
        const meta = document.createElement('div');
        meta.className = 'meta';
        meta.textContent = p.plan_id;
        li.append(main, meta);
        addActionRow(li, '应用', () => void applyPlan(p.plan_id));
        addActionRow(li, '丢弃', () => void discardPlan(p.plan_id), true);
        pendingList.appendChild(li);
      }
    }

    if (!out.undo?.length) {
      const li = document.createElement('li');
      li.className = 'meta';
      li.textContent = '没有可撤销的记录';
      undoList.appendChild(li);
    } else {
      for (const u of out.undo.slice(0, 5)) {
        const li = document.createElement('li');
        const main = document.createElement('div');
        main.textContent = u.summary ?? '';
        const meta = document.createElement('div');
        meta.className = 'meta';
        meta.textContent = `${u.undo_id} · ${u.applied_at ?? ''}`;
        li.append(main, meta);
        addActionRow(li, '撤销', () => void undoOne(u.undo_id));
        undoList.appendChild(li);
      }
    }
  } catch {
    pendingList.textContent = '读取失败';
  }
}

async function discardPlan(planId: string, silent = false): Promise<void> {
  try {
    const res = await chrome.runtime.sendMessage({
      type: 'plan-call',
      toolName: 'bookmark_plan_discard',
      args: { plan_id: planId },
    });
    const text = (res?.content ?? []).map((c: { text: string }) => c.text).join('\n');
    if (!silent) {
      showResult(res?.isError ? `丢弃失败：${text}` : `已丢弃 ${planId}（书签未变）`, res?.isError ? 'bad' : 'good');
    }
  } catch {
    if (!silent) showResult('丢弃失败：后台没有响应', 'bad');
  } finally {
    await loadHistory();
  }
}

async function undoOne(undoId: string): Promise<void> {
  try {
    const res = await chrome.runtime.sendMessage({
      type: 'plan-call',
      toolName: 'bookmark_plan_undo',
      args: { undo_id: undoId },
    });
    const text = (res?.content ?? []).map((c: { text: string }) => c.text).join('\n');
    showResult(res?.isError ? `撤销失败：${text}` : `已撤销 ${undoId}`, res?.isError ? 'bad' : 'good');
  } catch {
    showResult('撤销失败：后台没有响应', 'bad');
  } finally {
    await loadReport();
    await loadHistory();
  }
}

async function copyAgentPrompt(): Promise<void> {
  try {
    const out = (await chrome.runtime.sendMessage({ type: 'agent-prompt' })) as
      | { ok?: boolean; text?: string }
      | undefined;
    if (!out?.text) {
      showResult('没有生成请求', 'bad');
      return;
    }
    await navigator.clipboard.writeText(out.text);
    showResult('整理请求已复制。到对话里粘贴给 AI 即可（侧边栏不会自己调模型）。', 'good');
  } catch {
    showResult('复制失败：剪贴板不可用，请检查权限', 'bad');
  }
}

organizeBtn.addEventListener('click', () => {
  hidePreview();
  void previewOrganize();
});
refreshBtn.addEventListener('click', () => {
  showResult('');
  hidePreview();
  void loadReport();
  void loadHistory();
});
applyBtn.addEventListener('click', () => {
  if (currentPlanId) void applyPlan(currentPlanId);
});
cancelBtn.addEventListener('click', () => {
  const abandoned = currentPlanId;
  hidePreview();
  showResult('已取消，书签未变。');
  // 取消就把预览计划丢回垃圾桶，别让它堆在「待应用」里
  if (abandoned) void discardPlan(abandoned, true);
});
aiBtn.addEventListener('click', () => void copyAgentPrompt());

void loadReport();
void loadHistory();
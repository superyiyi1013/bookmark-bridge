const dot = document.getElementById('dot')!;
const statusText = document.getElementById('status-text')!;
const portInfo = document.getElementById('port-info')!;
const refreshBtn = document.getElementById('refresh-btn') as HTMLButtonElement;

// 版本号直接读 manifest，避免在 UI 里写死一份、跟着发版漂掉。
const versionEl = document.getElementById('version');
if (versionEl) {
  try {
    versionEl.textContent = `v${chrome.runtime.getManifest().version}`;
  } catch {
    versionEl.textContent = '';
  }
}

// A small hint line rendered under the status row. Created lazily so the popup
// HTML doesn't need to ship an empty element.
let hintEl: HTMLElement | null = null;
function setHint(text: string): void {
  if (!text) {
    if (hintEl) hintEl.style.display = 'none';
    return;
  }
  if (!hintEl) {
    hintEl = document.createElement('div');
    hintEl.id = 'hint';
    hintEl.style.marginTop = '8px';
    hintEl.style.fontSize = '11px';
    hintEl.style.lineHeight = '1.4';
    hintEl.style.color = '#b3261e';
    // Insert right after the status row so it reads as a hint under the dot.
    portInfo.insertAdjacentElement('beforebegin', hintEl);
  }
  hintEl.textContent = text;
  hintEl.style.display = 'block';
}

// Map a raw onDisconnect lastError into an actionable hint for the popup.
function hintForError(error: string | null): string {
  if (!error) return '';
  const e = error.toLowerCase();
  if (e.includes('not found') || e.includes('no such native') || e.includes('manifest')) {
    return '没找到原生宿主清单 —— 请运行：bunx chromium-bookmarks-mcp register';
  }
  if (e.includes('handshake')) {
    return '原生宿主已启动，但服务没起来 —— 请查看宿主日志。';
  }
  if (e.includes('forbidden') || e.includes('access') || e.includes('permission')) {
    return '原生宿主被拦截 —— 请检查清单里的 allowed_origins 与权限。';
  }
  return `已断开：${error}`;
}

async function showIdentity(): Promise<boolean> {
  try {
    const res = await chrome.runtime.sendMessage({ type: 'get-identity' });
    if (res?.status === 'success' && res.data) {
      const { browser, bookmarkCount } = res.data as { browser?: string; bookmarkCount?: number };
      const parts: string[] = ['已连接'];
      if (browser) parts.push(browser);
      statusText.textContent = parts.join(' — ');
      if (typeof bookmarkCount === 'number') {
        statusText.textContent += `，${bookmarkCount} 条书签`;
      }
      return true;
    }
  } catch {
    // Fall through to the plain "Connected" label.
  }
  return false;
}

async function checkStatus(): Promise<void> {
  try {
    const response = await chrome.runtime.sendMessage({ type: 'get-status' });
    if (response?.connected) {
      dot.className = 'dot connected';
      statusText.textContent = '已连接';
      const port = response.port ?? 19420;
      portInfo.textContent = `127.0.0.1:${port}`;
      portInfo.style.display = 'block';
      setHint('');
      await showIdentity();
    } else if (response?.connecting) {
      dot.className = 'dot disconnected';
      statusText.textContent = '连接中…';
      portInfo.style.display = 'none';
      setHint('');
    } else {
      dot.className = 'dot disconnected';
      statusText.textContent = '未连接';
      portInfo.style.display = 'none';
      setHint(hintForError(response?.lastError ?? null));
    }
  } catch {
    dot.className = 'dot disconnected';
    statusText.textContent = '出错了';
    portInfo.style.display = 'none';
    setHint('');
  }
}

async function forceReconnect(): Promise<void> {
  refreshBtn.disabled = true;
  statusText.textContent = '正在重连…';
  setHint('');
  try {
    await chrome.runtime.sendMessage({ type: 'force-reconnect' });
  } catch {
    // Ignore — checkStatus will reflect the failure.
  }
  await checkStatus();
  refreshBtn.disabled = false;
}

refreshBtn.addEventListener('click', forceReconnect);

// 打开侧边栏整理面板。chrome.sidePanel.open 需要用户手势，所以必须在 popup
// 自己的点击处理里调用（转给 SW 会丢掉手势）。
const panelBtn = document.getElementById('panel-btn') as HTMLButtonElement | null;
panelBtn?.addEventListener('click', () => {
  void (async () => {
    try {
      const win = await chrome.windows.getCurrent();
      if (win.id !== undefined) await chrome.sidePanel.open({ windowId: win.id });
      window.close();
    } catch {
      // 老版本 Chromium 没有 sidePanel.open：退化成提示。
      setHint('这个浏览器版本不支持侧边栏，请改用对话里的 agent 整理。');
    }
  })();
});

checkStatus();
setInterval(checkStatus, 3000);


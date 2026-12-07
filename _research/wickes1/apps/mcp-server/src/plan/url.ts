/**
 * URL 归一化 —— 标签以归一化 URL 为主键。
 *
 * 为什么要归一化：同一个页面会有 `?utm_source=...`、`#section`、末尾 `/` 这些
 * 噪声，浏览器里是几条不同的书签，但对用户来说是"同一个东西"。
 *
 * 刻意保守：只做**不会改变语义**的清理（去锚点、去跟踪参数、统一根路径斜杠、
 * 主机大小写交给 URL 解析器）。路径大小写、查询串顺序、非跟踪参数一律不动——
 * 归一化错了会把本该不同的书签合成一条，那比不归一化更糟。
 */

const TRACKING_PARAMS = /^(utm_[a-z]+|fbclid|gclid|dclid|msclkid|spm|ref|ref_src|igshid|yclid)$/i;

export function normalizeUrl(raw: string): string {
  const input = raw.trim();
  if (!input) return '';
  try {
    const url = new URL(input);
    url.hash = '';

    const drop: string[] = [];
    for (const key of url.searchParams.keys()) {
      if (TRACKING_PARAMS.test(key)) drop.push(key);
    }
    for (const key of drop) url.searchParams.delete(key);

    let href = url.toString();
    // 非根路径的末尾斜杠不影响语义：统一去掉
    if (url.pathname !== '/' && href.endsWith('/')) href = href.slice(0, -1);
    return href;
  } catch {
    return input;
  }
}

/** 只取 host，用于审计日志（隐私：不落完整 URL） */
export function hostOf(raw: string): string {
  try {
    return new URL(raw).host;
  } catch {
    return '';
  }
}
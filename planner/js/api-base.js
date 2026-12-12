// 外掛要打哪個後端（/api/chat、/api/tts）：純函式，外掛與測試共用
// 優先序：script 的 data-api（舊名 data-worker）→ 這台裝置的 localStorage "tag-worker-url" → 看網域自動判斷
// 自動判斷：本機 localhost／區網測試與 Cloudflare 臨時通道（*.trycloudflare.com）打同網站 /api/*；
// GitHub Pages（kuostve.github.io）沒有後端，改打正式 Worker；其他網域預設同網站
export const PROD_API = "https://travel-ai-guide.kuostve.workers.dev";

const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\]|::1)$|\.trycloudflare\.com$/i;
const PAGES = /^kuostve\.github\.io$/i;

export function resolveApiBase({ attr = "", stored = "", hostname = "" } = {}) {
  const pick = [attr, stored].map((s) => String(s || "").trim()).find(Boolean);
  if (pick) return pick.replace(/\/+$/, "");
  if (LOCAL.test(hostname)) return "";
  return PAGES.test(hostname) ? PROD_API : "";
}

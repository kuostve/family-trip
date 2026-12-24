// 離線導遊：沒網路或 AI 用不了的時候，用附近清單前 3 筆組一段固定句型的回答。
// 只用資料裡有的名稱、亮點、距離、步行分鐘、營業狀態；不編營業時間、價格、店名，也不假裝是 AI。
// 輸出會直接拿去轉語音，所以是一行純文字：沒有 Markdown、沒有條列符號、沒有換行。
export const LOCAL_TITLE = "離線導遊";

const MAX_ITEMS = 3;
const TAIL = "營業時間沒確認的要先查。";
const NO_MATCH_OPENER = "附近沒有符合的，先列最近的：";

// 亮點結尾的標點拿掉（句尾要自己接頓號或句號）
const trimEnd = (s) => String(s ?? "").replace(/[。．.！!？?，,、；;：:\s]+$/, "");

// 轉語音前清掉 Markdown 與條列符號：[字](網址) 只留字、* ` # ~~ __ 拿掉、每一行開頭的項目符號與編號拿掉、換行壓成空白
const LINE_MARK = /^[\s>\-+•·●○▪◦‣]+|^\d+[.)]\s+/;
function plain(s) {
  return String(s ?? "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*`#]|~~|__/g, "")
    .split(/[\r\n]+/)
    .map((line) => line.trim().replace(LINE_MARK, "").trim())
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/g, " ");
}

function distText(km) {
  if (!Number.isFinite(km) || km < 0) return "";
  if (km < 1) return `約 ${Math.max(1, Math.round(km * 1000))} 公尺`;
  return `約 ${km.toFixed(1)} 公里`;
}

// 走路分鐘優先；沒有才退回距離；兩個都沒有就不寫
function nearText(p) {
  if (Number.isFinite(p.walkMin)) return `約 ${Math.max(1, Math.round(p.walkMin))} 分鐘`;
  return distText(p.distKm);
}

// 營業狀態：只認 nearbyList 算出來的 open。沒給或不認得一律當沒確認，不會寫成有開
function openText(open) {
  if (open === "closed") return "今天休";
  if (open === "open") return "目前有開";
  return "營業時間沒確認";
}

function describe(p) {
  const parts = [nearText(p), trimEnd(plain(p.highlight)), openText(p.open)].filter(Boolean);
  return `${plain(p.name)}（${parts.join("，")}）`;
}

/**
 * localAnswer(question, { items, want, fallback, expandedTo })
 * items 是 nearbyList 的結果（已含 distKm、walkMin、open）；取前 3 筆有名字的。
 * question、want 先收著不用：句型要固定（畫面與 e2e 會比對），不依問題改寫。
 * 回傳 { title:"離線導遊", text, count, kind:"match"|"no-match"|"empty" }
 */
export function localAnswer(question, { items, want = [], fallback = null, expandedTo = null } = {}) {
  const picked = (Array.isArray(items) ? items : []).filter((p) => p && plain(p.name)).slice(0, MAX_ITEMS);

  if (!picked.length) {
    const km = Number(expandedTo);
    const range = Number.isFinite(km) && km > 0 ? `附近 ${km} km 內` : "附近";
    return { title: LOCAL_TITLE, text: `${range}沒有收錄的點，晚點有網路再問我，或先選別的區域。`, count: 0, kind: "empty" };
  }

  const list = `${picked.map(describe).join("、")}。${TAIL}`;
  if (fallback === "no-match") {
    return { title: LOCAL_TITLE, text: `${NO_MATCH_OPENER}${list}`, count: picked.length, kind: "no-match" };
  }
  return { title: LOCAL_TITLE, text: `附近可以去 ${list}`, count: picked.length, kind: "match" };
}

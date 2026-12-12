// 隨身導遊：最近景點與備援口播稿（純資料，不打 AI）
import { formatDistance } from "./geo.js";

// sorted：已依距離排序的 POI（含 distKm）
export const nearestPoi = (sorted) => (sorted && sorted.length ? sorted[0] : null);

// 畫面頂部那一行：「目前靠近：亞坤總店（約 220 m）」
export function nearLabel(poi) {
  return poi ? `目前靠近：${poi.name}（約 ${formatDistance(poi.distKm)}）` : "附近沒有收錄的景點，直接問我也可以";
}

function trimEnd(s) {
  return String(s).replace(/[。．.！!？?\s]+$/, "");
}

// AI 連不上時的備援口播稿（只拿去轉語音，不顯示在畫面上）
export function poiScript(poi) {
  const parts = [`我們現在在${poi.name}附近。`];
  if (poi.story) parts.push(trimEnd(poi.story) + "。");
  if (poi.highlight) parts.push("亮點是：" + trimEnd(poi.highlight) + "。");
  if (poi.avoid && poi.avoid !== "無特別") parts.push("提醒一下：" + trimEnd(poi.avoid) + "。");
  return parts.join(" ");
}

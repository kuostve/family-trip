// 附近清單的「中心點」怎麼決定、什麼時候自動開講、什麼時候重算（純函式，不碰 DOM、不碰真的 GPS）
import { haversineKm } from "./geo.js";

export const ACCURACY_OK_M = 300; // accuracy ≤ 300 m 算準
export const GPS_FRESH_MS = 120000; // 定位時間 ≤ 2 分鐘算新鮮
const DEFAULT_RADIUS_KM = 1.5;

const isPoint = (p) =>
  p != null && Number.isFinite(p.lat) && Number.isFinite(p.lng) && Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180;

// 決定中心點。判斷順序：
//   ① GPS 在旅程範圍外（離今晚住宿與所有區域都 > maxKmFromStay）先記下 outOfRange
//   ② GPS 準＋新鮮＋在範圍內 → order 1
//   ③ 使用者手動選了區域（manualAreaId 對得到 areas）→ order 3（壓過不準或範圍外的 GPS，壓不過 order 1）
//   ④ GPS 在範圍內但不準（accuracy > 300 m，或定位超過 2 分鐘）→ order 2
//   ⑤ GPS 在範圍外 → order 5（今晚住宿）；⑥ 其他（沒 GPS、被拒、不支援）→ order 4（今晚住宿）
// 範圍只看傳進來的 stay 與 areas（areasOf 自動產生的區域本來就含全部住宿）；maxKmFromStay 沒給就不判斷範圍外。
// gps.at 或 gps.accuracy 缺了：無法證明新鮮／準確，一律當不新鮮／不準
export function pickCenter({ gps, areas, manualAreaId, stay, maxKmFromStay, now = Date.now() } = {}) {
  const areaList = Array.isArray(areas) ? areas.filter(isPoint) : [];
  const stayOk = isPoint(stay);
  const g = isPoint(gps) ? gps : null;
  const acc = g && Number.isFinite(g.accuracy) && g.accuracy >= 0 ? g.accuracy : null;

  const refs = [...(stayOk ? [stay] : []), ...areaList];
  const outOfRange =
    Boolean(g) && Number.isFinite(maxKmFromStay) && refs.length > 0 &&
    refs.every((r) => haversineKm(g.lat, g.lng, r.lat, r.lng) > maxKmFromStay);
  const accurate = acc !== null && acc <= ACCURACY_OK_M;
  const fresh = g !== null && Number.isFinite(g.at) && now - g.at <= GPS_FRESH_MS;
  const manual = manualAreaId != null ? areaList.find((a) => a.id === manualAreaId) : undefined;

  const result = (order, kind, center, radiusKm, label, hint, extra = {}) => ({
    order, kind, center, radiusKm, ...extra, label, hint, autoIntroAllowed: order === 1, outOfRange,
  });

  if (g && accurate && fresh && !outOfRange) {
    return result(1, "gps", { lat: g.lat, lng: g.lng }, DEFAULT_RADIUS_KM, "目前位置", "📍 你在這附近", { accuracyM: acc });
  }
  if (manual) {
    const r = Number.isFinite(manual.radiusKm) && manual.radiusKm > 0 ? manual.radiusKm : DEFAULT_RADIUS_KM;
    return result(3, "area", { lat: manual.lat, lng: manual.lng }, r, manual.name, `目前用：${manual.name}`, { areaId: manual.id });
  }
  if (g && !outOfRange) {
    const hint = acc === null ? "定位不太準，要不要選區域？" : `定位不太準（約 ${Math.round(acc)} m），要不要選區域？`;
    const extra = acc === null ? {} : { accuracyM: acc };
    return result(2, "gps-coarse", { lat: g.lat, lng: g.lng }, Math.max(1, (acc ?? 0) / 1000), "目前位置（定位不準）", hint, extra);
  }

  // 剩下兩種都退到今晚住宿；沒有住宿資料時退到第一個區域，再沒有就沒有中心點
  const place = stayOk ? stay : areaList[0] || null;
  const center = place ? { lat: place.lat, lng: place.lng } : null;
  const name = place?.name || "";
  if (g && outOfRange) {
    return result(5, "stay-outofrange", center, DEFAULT_RADIUS_KM, name, "你還不在旅程範圍，先用今晚住宿附近介紹");
  }
  return result(4, "stay", center, DEFAULT_RADIUS_KM, name, `沒拿到定位，先用今晚住宿 ${name} 附近估算`);
}

// 自動開講：只有 order 1（GPS 準、新鮮、在範圍內）而且最近的點 ≤ autoIntroKm（預設 0.3 km）才會
export function shouldAutoIntro({ pick, nearest, autoIntroKm = 0.3 } = {}) {
  if (!pick || pick.order !== 1 || pick.autoIntroAllowed === false) return false;
  if (!nearest || !Number.isFinite(nearest.distKm)) return false;
  const limit = Number.isFinite(autoIntroKm) && autoIntroKm >= 0 ? autoIntroKm : 0.3; // null 會被當成 0，要擋
  return nearest.distKm <= limit;
}

// 重算節流：第一次一定算；之後兩次重算至少隔 minGapMs；移動超過 minMoveKm 或距上次 ≥ maxAgeMs 才算。
// 回 true 才更新「上次位置與時間」，所以一直小步移動，累計超過 minMoveKm 也會觸發
export function createRecalcGate({ minMoveKm = 0.15, maxAgeMs = 60000, minGapMs = 15000 } = {}) {
  let last = null;
  return {
    check(pos, nowMs = Date.now()) {
      if (!isPoint(pos) || !Number.isFinite(nowMs)) return false;
      const fire = () => { last = { lat: pos.lat, lng: pos.lng, at: nowMs }; return true; };
      if (!last) return fire();
      const gap = nowMs - last.at;
      if (gap < 0) return fire(); // 時鐘倒退：以這次為準，不然會一直卡住
      if (gap < minGapMs) return false;
      if (gap >= maxAgeMs || haversineKm(last.lat, last.lng, pos.lat, pos.lng) > minMoveKm) return fire();
      return false;
    },
    reset() { last = null; },
  };
}

// ---------- 手動選的區域（存 localStorage，當天有效）----------

export const areaKey = (tripId) => `tgw-area-${tripId}`;

// 讀不到、壞掉、跨日一律回 null；storage 為 null 或丟錯（Safari 無痕）也回 null，不丟錯
export function readArea(storage, tripId, todayISO) {
  try {
    if (!storage) return null;
    const raw = storage.getItem(areaKey(tripId));
    if (!raw) return null;
    const v = JSON.parse(raw);
    return v && typeof v.id === "string" && v.id && v.date === todayISO ? v.id : null;
  } catch {
    return null;
  }
}

// 寫不進去回 false，不丟錯；areaId 為 null（或空字串）就清掉
export function writeArea(storage, tripId, todayISO, areaId) {
  try {
    if (!storage) return false;
    if (areaId == null || areaId === "") storage.removeItem(areaKey(tripId));
    else storage.setItem(areaKey(tripId), JSON.stringify({ id: String(areaId), date: todayISO }));
    return true;
  } catch {
    return false;
  }
}

// 定位近鄰推薦（純函式，不碰 DOM、不打網路；時間由呼叫端傳進來，測試才能固定）
import { haversineKm, formatDistance } from "./geo.js";

// 六個切換鈕。好看／好玩／好買／私房 看 category；雨備、親子 看 tags
export const WANTS = ["好看", "好玩", "好買", "私房", "雨備", "親子"];

// 問句關鍵字 → 想要的類別（回傳順序固定照 WANTS，不看問句裡誰先出現）
const WANT_WORDS = {
  好看: ["拍照", "風景", "景色", "夜景", "好看"],
  好玩: ["好玩", "樂園", "遊樂", "放電"],
  好買: ["買", "逛街", "購物", "伴手禮", "outlet", "商場", "百貨"],
  私房: ["私房", "秘境", "在地", "當地人"],
  雨備: ["雨", "室內", "冷氣", "太熱", "太曬"],
  親子: ["小孩", "小朋友", "孩子", "兒童", "親子"],
};

export function wantsFromQuestion(q) {
  if (typeof q !== "string" || !q) return [];
  const s = q.toLowerCase();
  return WANTS.filter((w) => WANT_WORDS[w].some((k) => s.includes(k)));
}

// 分類組（任一符合即可）：want → category 值
const CATEGORY_OF = { 好看: "好看", 好玩: "好玩", 好買: "好買", 私房: "當地人才知道" };

const asWantList = (want) => (Array.isArray(want) ? want : want ? [want] : []).filter((w) => WANTS.includes(w));

// want 為 [] 一律 true；不認得的字（不在 WANTS 裡）直接略過，不當成條件
export function matchesWant(poi, want) {
  const list = asWantList(want);
  if (!list.length) return true;
  const tags = Array.isArray(poi?.tags) ? poi.tags : [];
  const cats = list.filter((w) => w in CATEGORY_OF);
  if (cats.length && !cats.some((w) => poi?.category === CATEGORY_OF[w])) return false;
  if (list.includes("雨備") && !(tags.includes("雨備") || tags.includes("室內") || poi?.indoor === true)) return false;
  if (list.includes("親子") && !tags.includes("適合小孩")) return false;
  return true;
}

// 走路分鐘：直線 × 1.3 ÷ 步速（長輩 3 km/h，否則 4.5 km/h），四捨五入，至少 1
export function walkMinutes(distKm, elders) {
  const km = Number.isFinite(distKm) && distKm > 0 ? distKm : 0;
  const speed = elders ? 3 : 4.5;
  return Math.max(1, Math.round(((km * 1.3) / speed) * 60));
}

// ---------- 營業狀態 ----------

const DOW = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const DAY_MS = 86400000;
// 前一天沒資料時，凌晨 6 點前不敢說「休息」：可能是前一天跨午夜的時段延伸過來
const CARRYOVER_UNKNOWN_BEFORE_MIN = 6 * 60;

// "YYYY-MM-DD" → 當天 00:00 UTC 的毫秒。一律用 UTC 算星期，才不會被執行環境的時區影響
function parseDate(iso) {
  const m = typeof iso === "string" && /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) return null;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return new Date(ms).toISOString().slice(0, 10) === iso ? ms : null; // 2027-02-30 這種不存在的日子擋掉
}

// "HH:MM" → 當天第幾分鐘（0..1439）
function parseTime(s) {
  const m = typeof s === "string" && /^(\d{1,2}):(\d{2})$/.exec(s);
  if (!m) return null;
  const h = Number(m[1]), mi = Number(m[2]);
  return h <= 23 && mi <= 59 ? h * 60 + mi : null;
}

// "HH:MM-HH:MM" → { s, e, over }；e 可以是 24:00（1440）；e < s 就是跨午夜；s === e 看不出意思，當壞格式
function parseWindow(str) {
  const m = typeof str === "string" && /^\s*(\d{1,2}):(\d{2})\s*[-–]\s*(\d{1,2}):(\d{2})\s*$/.exec(str);
  if (!m) return null;
  const sh = Number(m[1]), sm = Number(m[2]), eh = Number(m[3]), em = Number(m[4]);
  if (sh > 23 || sm > 59 || em > 59 || eh > 24 || (eh === 24 && em !== 0)) return null;
  const s = sh * 60 + sm, e = eh * 60 + em;
  return s === e ? null : { s, e, over: e < s };
}

// 某一天的有效時段：exceptions[日期] 優先，沒有才看 weekly。沒寫或型別壞掉回 null（＝不知道）
function windowsOf(hours, dayMs) {
  const iso = new Date(dayMs).toISOString().slice(0, 10);
  const ex = hours.exceptions;
  let arr;
  if (ex && typeof ex === "object" && Object.prototype.hasOwnProperty.call(ex, iso)) arr = ex[iso];
  else if (hours.weekly && typeof hours.weekly === "object") arr = hours.weekly[DOW[new Date(dayMs).getUTCDay()]];
  if (!Array.isArray(arr)) return null;
  const wins = [];
  let bad = false;
  for (const x of arr) {
    const w = parseWindow(x);
    if (w) wins.push(w); else bad = true;
  }
  return { wins, bad };
}

// 營業狀態。原則：沒資料就 unknown，絕不當成有開；只有資料明確說休息才 closed。
// dateISO、timeHHMM 要是「旅程時區」的日期與時間（用 trip.js 的 nowInTz 算），不是手機的
export function openStatus(poi, dateISO, timeHHMM) {
  const hours = poi && poi.hours;
  if (!hours || typeof hours !== "object" || hours.verified !== true) return "unknown";
  const dayMs = parseDate(dateISO);
  const t = parseTime(timeHHMM);
  if (dayMs === null || t === null) return "unknown";

  const today = windowsOf(hours, dayMs);
  const prev = windowsOf(hours, dayMs - DAY_MS);
  // 凌晨：前一天跨午夜的時段還在營業（前一天自己的 exceptions 也算）
  if (prev && prev.wins.some((w) => w.over && t < w.e)) return "open";
  // 當天的時段（跨午夜的時段，當天只算開始那一段）
  if (today && today.wins.some((w) => t >= w.s && (w.over || t < w.e))) return "open";

  if (!today || today.bad) return "unknown";
  if ((!prev || prev.bad) && t < CARRYOVER_UNKNOWN_BEFORE_MIN) return "unknown";
  return "closed"; // 當天資料齊全、沒有任何時段涵蓋這個時間（含空陣列＝當天休息）
}

// ---------- 附近清單 ----------

const RADIUS_STEPS = [1.5, 3, 10, 30];
const NO_MATCH_COUNT = 3;

function hasElders(party) {
  return Boolean(party && (party.flags?.elders || party.elders > 0));
}

const validPoint = (p) => p && Number.isFinite(p.lat) && Number.isFinite(p.lng);

// 把 closed 穩定地搬到尾端（不刪，畫面要看得到「今天沒開」）
const closedLast = (items) => [...items.filter((x) => x.open !== "closed"), ...items.filter((x) => x.open === "closed")];

function withMeta(m, { want, openAt, elders }) {
  const open = openAt ? openStatus(m.poi, openAt.date, openAt.time) : "unknown";
  const walkMin = walkMinutes(m.distKm, elders);
  const reasons = [`離你 ${formatDistance(m.distKm)}`, `走路約 ${walkMin} 分鐘`];
  if (want.length) reasons.push(`符合：${want.join("、")}`);
  if (open === "open") reasons.push("目前有開");
  else if (open === "closed") reasons.push("目前沒開");
  else reasons.push("營業時間未確認");
  if (m.poi.coordStatus === "pending_verify") reasons.push("位置待核");
  return { ...m.poi, distKm: m.distKm, walkMin, open, reasons };
}

// 依中心點挑附近的點。回傳陣列，陣列上另掛 expandedTo／fallback／radiusKm 三個屬性
// （陣列再 slice／filter 就會掉掉這三個屬性，要用請先讀出來）
//   半徑 1.5 → 3 → 10 → 30 km 逐步放大（起點是 opts.radiusKm）：放大是看「符合 want 的」有沒有
//   放到 30 km 還是 0 筆：fallback "none"；符合的 0 筆但不篩的有：回不篩的最近 3 筆，fallback "no-match"
export function nearbyList(pois, center, opts = {}) {
  const startKm = Number.isFinite(opts.radiusKm) && opts.radiusKm > 0 ? opts.radiusKm : 1.5;
  const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : 8;
  const want = asWantList(opts.want);
  const ctx = { want, openAt: opts.openAt || null, elders: hasElders(opts.party) };
  const steps = [startKm, ...RADIUS_STEPS.filter((r) => r > startKm)];

  const done = (items, radiusKm, fallback) => {
    const out = items.map((m) => withMeta(m, ctx));
    out.radiusKm = radiusKm;
    out.expandedTo = radiusKm > startKm ? radiusKm : null;
    out.fallback = fallback;
    return out;
  };
  if (!Array.isArray(pois) || !validPoint(center)) return done([], startKm, "none");

  // 距離相同時用原陣列順序，結果每次一樣
  const all = pois
    .map((poi, idx) => ({ poi, idx, distKm: validPoint(poi) ? haversineKm(center.lat, center.lng, poi.lat, poi.lng) : NaN }))
    .filter((m) => Number.isFinite(m.distKm))
    .sort((a, b) => a.distKm - b.distKm || a.idx - b.idx);

  for (const r of steps) {
    const hits = all.filter((m) => m.distKm <= r && matchesWant(m.poi, want));
    if (hits.length) {
      // 先取最近的 limit 筆，再把 closed 搬到尾端：最近的那間休息的店不會被擠掉
      const top = hits.slice(0, limit).map((m) => withMeta(m, ctx));
      const out = closedLast(top);
      out.radiusKm = r;
      out.expandedTo = r > startKm ? r : null;
      out.fallback = null;
      return out;
    }
  }
  const last = steps[steps.length - 1];
  const near = all.filter((m) => m.distKm <= last);
  if (!near.length) return done([], last, "none");
  const top = near.slice(0, Math.min(NO_MATCH_COUNT, limit)).map((m) => withMeta(m, { ...ctx, want: [] }));
  const out = closedLast(top);
  out.radiusKm = last;
  out.expandedTo = last > startKm ? last : null;
  out.fallback = "no-match";
  return out;
}

// ---------- 區域 ----------

const slug = (s) =>
  String(s).normalize("NFD").replace(/\p{M}+/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "");

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

// 區域清單：有 data.trip.guide.areas 就原樣回；沒有就用每間住宿加每個城市的景點中心點自動產生（不改輸入）
export function areasOf(data) {
  const given = data?.trip?.guide?.areas;
  if (Array.isArray(given) && given.length) return given;

  const areas = [];
  (Array.isArray(data?.stays) ? data.stays : []).forEach((s, i) => {
    if (!validPoint(s)) return;
    areas.push({ id: `stay-${i}`, name: s.name, lat: s.lat, lng: s.lng, radiusKm: 1.2 });
  });

  const byCity = new Map();
  for (const p of Array.isArray(data?.pois) ? data.pois : []) {
    if (!p || typeof p.city !== "string" || !p.city || !validPoint(p)) continue;
    if (!byCity.has(p.city)) byCity.set(p.city, []);
    byCity.get(p.city).push(p);
  }
  const used = new Set();
  for (const [city, list] of byCity) {
    const lat = list.reduce((a, p) => a + p.lat, 0) / list.length;
    const lng = list.reduce((a, p) => a + p.lng, 0) / list.length;
    const far = Math.max(...list.map((p) => haversineKm(lat, lng, p.lat, p.lng)));
    let id = `city-${slug(city) || "unknown"}`;
    for (let n = 2; used.has(id); n++) id = `city-${slug(city) || "unknown"}-${n}`; // 兩個城市名稱轉出同一串時加序號
    used.add(id);
    areas.push({ id, name: city, lat, lng, radiusKm: clamp(Math.ceil(far * 10) / 10, 1.5, 30) });
  }
  return areas;
}

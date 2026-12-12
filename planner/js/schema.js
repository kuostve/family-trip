// 旅程資料驗證（與 schema/trip.schema.json 對應的輕量檢查，供前端載入時把關）
const CATEGORIES = new Set(["好看", "好玩", "好買", "當地人才知道"]);
const EVENT_TYPES = new Set(["trans", "spot", "food", "stay", "alt"]);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isNum(n) {
  return typeof n === "number" && Number.isFinite(n);
}

export function validateTrip(data) {
  const errors = [];
  const req = (cond, msg) => { if (!cond) errors.push(msg); };

  req(data && typeof data === "object", "根節點必須是物件");
  if (!data || typeof data !== "object") return { ok: false, errors };

  const t = data.trip;
  req(t && typeof t === "object", "缺少 trip");
  if (t) {
    req(typeof t.id === "string" && t.id.length > 0, "trip.id 必填");
    req(typeof t.name === "string" && t.name.length > 0, "trip.name 必填");
    req(DATE_RE.test(t.start || ""), "trip.start 須為 YYYY-MM-DD");
    req(DATE_RE.test(t.end || ""), "trip.end 須為 YYYY-MM-DD");
    req(typeof t.tz === "string" && t.tz.length > 0, "trip.tz 必填");
    req(Number.isInteger(t.days) && t.days >= 1, "trip.days 須為正整數");
  }

  const party = data.party;
  req(party && typeof party === "object", "缺少 party");
  if (party) {
    req(Array.isArray(party.phases) && party.phases.length > 0, "party.phases 至少一筆");
    (party.phases || []).forEach((ph, i) => {
      req(DATE_RE.test(ph.from || "") && DATE_RE.test(ph.to || ""), `party.phases[${i}] from/to 須為日期`);
      for (const k of ["adults", "kids", "elders"]) {
        req(Number.isInteger(ph[k]) && ph[k] >= 0, `party.phases[${i}].${k} 須為非負整數`);
      }
    });
    req(party.flags && typeof party.flags === "object", "party.flags 必填");
  }

  req(Array.isArray(data.days) && data.days.length > 0, "days 至少一天");
  (data.days || []).forEach((d, i) => {
    req(DATE_RE.test(d.date || ""), `days[${i}].date 須為 YYYY-MM-DD`);
    req(typeof d.title === "string" && d.title.length > 0, `days[${i}].title 必填`);
    req(Array.isArray(d.events), `days[${i}].events 須為陣列`);
    (d.events || []).forEach((e, j) => {
      req(typeof e.t === "string" && e.t.length > 0, `days[${i}].events[${j}].t 必填`);
      req(typeof e.title === "string" && e.title.length > 0, `days[${i}].events[${j}].title 必填`);
      req(EVENT_TYPES.has(e.type), `days[${i}].events[${j}].type 須為 trans/spot/food/stay/alt`);
    });
  });

  req(Array.isArray(data.stays), "stays 須為陣列");
  (data.stays || []).forEach((s, i) => {
    req(typeof s.name === "string" && s.name.length > 0, `stays[${i}].name 必填`);
    req(isNum(s.lat) && Math.abs(s.lat) <= 90, `stays[${i}].lat 範圍錯誤`);
    req(isNum(s.lng) && Math.abs(s.lng) <= 180, `stays[${i}].lng 範圍錯誤`);
  });

  req(Array.isArray(data.tickets), "tickets 須為陣列");
  (data.tickets || []).forEach((tk, i) => {
    req(typeof tk.name === "string" && tk.name.length > 0, `tickets[${i}].name 必填`);
  });

  req(Array.isArray(data.pois), "pois 須為陣列");
  const ids = new Set();
  (data.pois || []).forEach((p, i) => {
    req(typeof p.id === "string" && p.id.length > 0, `pois[${i}].id 必填`);
    if (p.id) {
      req(!ids.has(p.id), `pois[${i}].id 重複：${p.id}`);
      ids.add(p.id);
    }
    req(typeof p.name === "string" && p.name.length > 0, `pois[${i}].name 必填`);
    req(typeof p.city === "string" && p.city.length > 0, `pois[${i}].city 必填`);
    req(isNum(p.lat) && Math.abs(p.lat) <= 90 && p.lat !== 0, `pois[${i}].lat 範圍錯誤`);
    req(isNum(p.lng) && Math.abs(p.lng) <= 180 && p.lng !== 0, `pois[${i}].lng 範圍錯誤`);
    req(CATEGORIES.has(p.category), `pois[${i}].category 須為四分類之一（收到：${p.category}）`);
    req(Number.isInteger(p.walk_min) && p.walk_min >= 0, `pois[${i}].walk_min 須為非負整數`);
    req(Array.isArray(p.tags), `pois[${i}].tags 須為陣列`);
    for (const k of ["highlight", "avoid", "story", "source"]) {
      req(typeof p[k] === "string" && p[k].length > 0, `pois[${i}].${k} 必填`);
    }
    req(DATE_RE.test(p.updated || ""), `pois[${i}].updated 須為 YYYY-MM-DD`);
  });

  return { ok: errors.length === 0, errors };
}

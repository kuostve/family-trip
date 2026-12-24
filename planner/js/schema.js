// 旅程資料驗證（與 schema/trip.schema.json 對應的輕量檢查，供前端載入時把關）
const CATEGORIES = new Set(["好看", "好玩", "好買", "當地人才知道"]);
const EVENT_TYPES = new Set(["trans", "spot", "food", "stay", "alt"]);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
// 營業時段 "HH:MM-HH:MM"：可以跨午夜（18:00-02:00），結尾可寫 24:00；全形破折號、單位數小時（9:00）都不收
const TIME_RANGE_RE = /^([01]\d|2[0-3]):[0-5]\d-(([01]\d|2[0-3]):[0-5]\d|24:00)$/;
const WEEK_DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
const COORD_STATUS = new Set(["verified", "pending_verify"]);

function isNum(n) {
  return typeof n === "number" && Number.isFinite(n);
}
// JSON 的物件：排除 null 與陣列（typeof 兩者都是 "object"）
const isObj = (o) => o !== null && typeof o === "object" && !Array.isArray(o);
const nonEmpty = (s) => typeof s === "string" && s.length > 0;
const nonBlank = (s) => typeof s === "string" && s.trim().length > 0;

// 選填欄位 trip.guide：每個欄位都可以不寫，寫了就要型別對（schema/trip.schema.json 同一組規則）
function checkGuide(g, req) {
  req(isObj(g), "trip.guide 須為物件");
  if (!isObj(g)) return;
  if (g.locale !== undefined) req(nonEmpty(g.locale), "trip.guide.locale 須為非空字串");
  if (g.autoIntroKm !== undefined) req(isNum(g.autoIntroKm) && g.autoIntroKm >= 0, "trip.guide.autoIntroKm 須為不小於 0 的數字");
  if (g.maxKmFromStay !== undefined) req(isNum(g.maxKmFromStay) && g.maxKmFromStay > 0, "trip.guide.maxKmFromStay 須為大於 0 的數字");
  if (g.cityAliases !== undefined) {
    req(isObj(g.cityAliases), "trip.guide.cityAliases 須為物件");
    if (isObj(g.cityAliases)) {
      for (const [name, term] of Object.entries(g.cityAliases)) {
        req(nonBlank(name), "trip.guide.cityAliases 的別名不能是空字串");
        req(nonBlank(term), `trip.guide.cityAliases.${name} 須為非空字串（英文小寫城市關鍵字）`);
      }
    }
  }
  if (g.areas !== undefined) {
    req(Array.isArray(g.areas), "trip.guide.areas 須為陣列");
    const ids = new Set();
    (Array.isArray(g.areas) ? g.areas : []).forEach((a, i) => {
      const at = `trip.guide.areas[${i}]`;
      req(isObj(a), `${at} 須為物件`);
      if (!isObj(a)) return;
      req(nonEmpty(a.id), `${at}.id 必填`);
      if (nonEmpty(a.id)) {
        req(!ids.has(a.id), `${at}.id 重複：${a.id}`);
        ids.add(a.id);
      }
      req(nonEmpty(a.name), `${at}.name 必填`);
      req(isNum(a.lat) && Math.abs(a.lat) <= 90, `${at}.lat 範圍錯誤`);
      req(isNum(a.lng) && Math.abs(a.lng) <= 180, `${at}.lng 範圍錯誤`);
      req(isNum(a.radiusKm) && a.radiusKm > 0, `${at}.radiusKm 須為大於 0 的數字`);
    });
  }
}

// 營業時段陣列（空陣列＝當天休息）
function checkRanges(v, path, req) {
  req(Array.isArray(v), `${path} 須為時段陣列（休息寫成空陣列）`);
  if (!Array.isArray(v)) return;
  v.forEach((r, j) => req(typeof r === "string" && TIME_RANGE_RE.test(r), `${path}[${j}] 須為 "HH:MM-HH:MM"（收到：${String(r)}）`));
}

// 選填欄位 pois[].hours：weekly 只收 mon..sun，exceptions 的鍵是日期；verified 等欄位只驗型別
function checkHours(h, at, req) {
  req(isObj(h), `${at} 須為物件`);
  if (!isObj(h)) return;
  if (h.weekly !== undefined) {
    req(isObj(h.weekly), `${at}.weekly 須為物件`);
    if (isObj(h.weekly)) {
      for (const [day, v] of Object.entries(h.weekly)) {
        if (!WEEK_DAYS.includes(day)) req(false, `${at}.weekly 的鍵只能是 mon..sun（收到：${day}）`);
        else if (v !== undefined) checkRanges(v, `${at}.weekly.${day}`, req);
      }
    }
  }
  if (h.exceptions !== undefined) {
    req(isObj(h.exceptions), `${at}.exceptions 須為物件`);
    if (isObj(h.exceptions)) {
      for (const [date, v] of Object.entries(h.exceptions)) {
        req(DATE_RE.test(date), `${at}.exceptions 的鍵須為 YYYY-MM-DD（收到：${date}）`);
        checkRanges(v, `${at}.exceptions.${date}`, req);
      }
    }
  }
  for (const k of ["note", "source"]) if (h[k] !== undefined) req(typeof h[k] === "string", `${at}.${k} 須為字串`);
  if (h.checked !== undefined) req(typeof h.checked === "string" && DATE_RE.test(h.checked), `${at}.checked 須為 YYYY-MM-DD`);
  if (h.verified !== undefined) req(typeof h.verified === "boolean", `${at}.verified 須為 true／false`);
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
    if (t.guide !== undefined) checkGuide(t.guide, req);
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
    // 以下全是選填：沒寫就略過，寫了就要型別對
    if (p.area !== undefined) req(nonEmpty(p.area), `pois[${i}].area 須為非空字串`);
    if (p.indoor !== undefined) req(typeof p.indoor === "boolean", `pois[${i}].indoor 須為 true／false`);
    if (p.audio !== undefined) req(nonEmpty(p.audio), `pois[${i}].audio 須為非空字串（音檔檔名）`);
    if (p.coordSource !== undefined) req(nonEmpty(p.coordSource), `pois[${i}].coordSource 須為非空字串`);
    if (p.coordStatus !== undefined) req(COORD_STATUS.has(p.coordStatus), `pois[${i}].coordStatus 須為 verified 或 pending_verify`);
    if (p.coordNote !== undefined) req(typeof p.coordNote === "string", `pois[${i}].coordNote 須為字串`);
    if (p.hours !== undefined) checkHours(p.hours, `pois[${i}].hours`, req);
  });

  return { ok: errors.length === 0, errors };
}

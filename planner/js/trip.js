// 旅程資料的日期／成員／住宿查詢（純函式，外掛與測試共用）

export function todayInTz(tz, now = new Date()) {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

// 旅程時區的「現在」：{ date: "YYYY-MM-DD", time: "HH:MM" }。一律用 trip.tz 算，不看手機自己的時區
// （手機還設台灣、人在維也納夏令時間，營業狀態也要照維也納的時間判斷）
export function nowInTz(tz, now = new Date()) {
  let time;
  try { time = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(now); }
  catch { time = now.toTimeString().slice(0, 5); }
  return { date: todayInTz(tz, now), time };
}

// 今天在行程內就回今天，否則回第一天（出發前打開也有東西看）
export function currentDay(data, today) {
  return data.days.find((d) => d.date === today) || data.days[0];
}

export function currentParty(data, today) {
  const phases = data.party.phases;
  const ph = phases.find((p) => p.from <= today && today <= p.to) || phases[0];
  return { ...ph, wheelchair: Boolean(data.party.flags?.wheelchair) };
}

// 無定位時的中心點：「今晚睡的那間」。nights 格式 "M/D–M/D"＝入住日到退房日（7/23–7/26 睡 23、24、25 三晚）。
//   ① 入住日（含）到退房日（不含）：換飯店當天（7/26）歸新的那間，因為今晚睡新的，早上才從舊的退房
//   ② 找不到今晚的住宿（最後一間的退房日、退房後到旅程最後一天、兩段住宿中間有空檔）：用最近退房的那間，人還在它附近
//   ③ 旅程開始前（例如 7/22 搭機日）、旅程結束後、或 nights 寫法對不上：用第一間住宿
// 日期只比月日；旅程跨年（12/30–1/2）時，比旅程起始月份早的月份算隔年。
export function stayForDay(data, day) {
  const base = Number(String(data.trip?.start || "").slice(5, 7)) || 1;
  const ord = (m, d) => (Number(m) < base ? Number(m) + 12 : Number(m)) * 100 + Number(d);
  const md = ord(day.date.slice(5, 7), day.date.slice(8, 10));
  const ranges = [];
  for (const st of data.stays) {
    const m = String(st.nights || "").match(/(\d{1,2})\/(\d{1,2})\s*[–-]\s*(\d{1,2})\/(\d{1,2})/);
    if (m) ranges.push({ st, from: ord(m[1], m[2]), to: ord(m[3], m[4]) });
  }
  const tonight = ranges.find((r) => r.from <= md && md < r.to);
  if (tonight) return tonight.st;
  const endStr = String(data.trip?.end || "");
  const end = endStr ? ord(endStr.slice(5, 7), endStr.slice(8, 10)) : null;
  if (end !== null && md <= end) {
    const left = ranges.filter((r) => r.to <= md).sort((a, b) => b.to - a.to)[0];
    if (left) return left.st;
  }
  return data.stays[0];
}

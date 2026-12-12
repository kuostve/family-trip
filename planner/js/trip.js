// 旅程資料的日期／成員／住宿查詢（純函式，外掛與測試共用）

export function todayInTz(tz, now = new Date()) {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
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

// 無定位時的中心點：當天住宿；nights 格式 "M/D–M/D"，對不到就用第一間住宿
export function stayForDay(data, day) {
  const md = Number(day.date.slice(5, 7)) * 100 + Number(day.date.slice(8, 10));
  return data.stays.find((st) => {
    const m = String(st.nights || "").match(/(\d{1,2})\/(\d{1,2})\s*[–-]\s*(\d{1,2})\/(\d{1,2})/);
    if (!m) return false;
    return Number(m[1]) * 100 + Number(m[2]) <= md && md <= Number(m[3]) * 100 + Number(m[4]);
  }) || data.stays[0];
}

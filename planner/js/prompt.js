// AI 隨身導遊 prompt 組裝：注入 GPS、當天行程、同行結構、附近 POI（POI 資料只在幕後當知識庫，不印在畫面上）
// ctx: { trip, day, party, gps:{lat,lng}|null, nearby:[poi+distKm], others?:[poi], history?:[{role,text}] }
const trimEnd = (s) => String(s ?? "").replace(/[。．.！!？?\s]+$/, "");
const distText = (km) => (km == null ? "?" : km < 1 ? `${Math.round(km * 1000)} 公尺` : `${km.toFixed(1)} 公里`);

function contextLines(ctx) {
  const lines = [];
  const t = ctx.trip;
  lines.push(`你是「${t.name}」的隨身導遊，請用繁體中文、白話、簡短回答。`);
  lines.push(`旅程期間：${t.start} 到 ${t.end}（時區 ${t.tz}）。`);

  if (ctx.gps) {
    lines.push(`使用者目前座標：lat ${ctx.gps.lat.toFixed(5)}, lng ${ctx.gps.lng.toFixed(5)}。`);
  } else {
    lines.push(`使用者目前座標：未取得定位${ctx.stay ? `，先當作在今晚住宿「${ctx.stay.name}」附近` : ""}。`);
  }

  if (ctx.party) {
    const p = ctx.party;
    const parts = [];
    if (p.adults) parts.push(`大人 ${p.adults} 位`);
    if (p.kids) parts.push(`小孩 ${p.kids} 位`);
    if (p.elders) parts.push(`長輩 ${p.elders} 位`);
    lines.push(`同行成員：${parts.join("、") || "未提供"}${p.wheelchair ? "（有輪椅使用者）" : ""}。`);
  }

  if (ctx.day) {
    lines.push(`今天行程（${ctx.day.date} ${ctx.day.title}）：`);
    for (const e of ctx.day.events) {
      lines.push(`- ${e.t} ${e.title}${e.note ? `（${e.note}）` : ""}`);
    }
  }

  if (ctx.nearby && ctx.nearby.length) {
    lines.push("附近景點資料（近到遠，回答以這些資料為準）：");
    for (const p of ctx.nearby) {
      const extra = [
        p.walk_min ? `步行約 ${p.walk_min} 分` : "",
        p.story ? `故事：${trimEnd(p.story)}` : "",
        p.avoid && p.avoid !== "無特別" ? `提醒：${trimEnd(p.avoid)}` : "",
      ].filter(Boolean).join("；");
      lines.push(`- ${p.name}（${p.category}，距離約 ${distText(p.distKm)}）：${trimEnd(p.highlight)}${extra ? `；${extra}` : ""}`);
    }
  }
  if (ctx.others && ctx.others.length) {
    lines.push(`其他收錄的點（較遠）：${ctx.others.map((p) => p.name).join("、")}。`);
  }
  if (ctx.history && ctx.history.length) {
    lines.push("剛剛的對話：");
    for (const m of ctx.history) lines.push(`${m.role === "user" ? "團員" : "導遊"}：${m.text}`);
  }
  return lines;
}

export function buildGuidePrompt(ctx, question) {
  return [...contextLines(ctx), `使用者問題：${question}`].join("\n");
}

// 「聽導遊介紹」：請 AI 依資料生一段現場口播稿（不先顯示在畫面上，直接轉語音）
export function buildIntroPrompt(ctx, poi) {
  return [
    ...contextLines(ctx),
    `請你現在用台灣領隊在現場帶團的口吻，主動跟團員介紹我們正靠近的「${poi.name}」（距離約 ${distText(poi.distKm)}）。`,
    "依上面資料講它的小故事、最值得看或吃的亮點，以及一個貼心提醒；照顧到同行的長輩小孩。",
    "像真的在現場講話，80 到 150 字，不要條列，最後邀請大家有問題直接問你。",
  ].join("\n");
}

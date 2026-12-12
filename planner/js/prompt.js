// AI 隨身導遊 prompt 組裝：注入 GPS、當天行程、同行結構、附近 POI（POI 資料只在幕後當知識庫，不印在畫面上）
// ctx: { trip, day, party, gps:{lat,lng}|null, stay?, now?:{date,time}, nearby:[poi+distKm], related?:[poi+distKm], others?:[poi], history?:[{role,text}] }
// 提問時另外依問題關鍵字從「全部」POI 撈最相關的幾筆（searchPois），跨城市也找得到，不只看附近
const trimEnd = (s) => String(s ?? "").replace(/[。．.！!？?\s]+$/, "");
const distText = (km) => (km == null ? "?" : km < 1 ? `${Math.round(km * 1000)} 公尺` : `${km.toFixed(1)} 公里`);

// Worker 收到的 prompt 只留前 6000 字，前端先控制在這以內，問題才不會被切掉
export const MAX_PROMPT = 5800;

// 罐頭開場白：prompt 先禁止，回答若還是這樣開頭就由 stripOpener 拿掉
const BANNED = "「各位大哥大姐」「哈囉大家好」「大家好」「各位團員」「好的」「沒問題」";
const RULES = [
  "回答規則：",
  `1. 第一句就直接回答問題本身，不要開場白或客套話；禁止用${BANNED}這類固定開頭，每次依問題和現場情境自然切入，用詞要有變化。`,
  "2. 講具體：點名店家或景點、距離或走幾分鐘、怎麼點菜或怎麼走、要避開的時段或雷點；同行有長輩小孩就順帶說適不適合。",
  "3. 只根據下面的資料和行程回答；資料裡沒寫的店名、價格、營業時間，就老實說資料庫沒寫、要再查，不要自己編。",
  "4. 問的是別的城市或別天的點，就用「跟問題最相關的資料」回答，不要硬扯附近的點。",
];

const INTENTS = [
  [/吃|餐|飯|麵|美食|小吃|餓|點心|咖啡|甜點|喝|糕|蛋塔|海鮮/, ["美食"]],
  [/雨|室內|冷氣|太熱|太曬/, ["雨備", "室內"]],
  [/小孩|小朋友|孩子|兒童/, ["適合小孩"]],
  [/長輩|老人|爸媽|阿公|阿嬤|爺爺|奶奶|輪椅/, ["適合長輩"]],
  [/晚上|夜/, ["夜間"]],
  [/買|逛街|購物|伴手禮|outlet|商場|百貨/i, ["好買"]],
  [/拍照|風景|景色|夜景/, ["好看"]],
  [/秘境|在地|當地人|私房/, ["當地人才知道"]],
  [/新加坡|獅城/, ["singapore"]], [/新山/, ["johor bahru"]], [/迪沙魯|笛沙魯/, ["desaru"]],
  [/布拉格/, ["prague"]], [/庫倫洛夫|克倫洛夫|ck ?小鎮/i, ["český krumlov"]], [/薩爾斯?茲堡/, ["salzburg"]],
  [/哈修塔特|哈爾施塔特/, ["hallstatt"]], [/維也納/, ["vienna"]], [/沃夫岡/, ["st. wolfgang"]], [/吉爾根/, ["st. gilgen"]],
  [/杜倫施坦/, ["dürnstein"]], [/伊舍/, ["bad ischl"]], [/帕恩多夫/, ["parndorf"]], [/赫倫斯科/, ["hřensko"]],
];
const STOP = new Set(("什麼 哪裡 哪個 哪一 哪家 哪間 可以 我們 你們 現在 附近 有沒 沒有 一下 怎麼 這裡 那裡 這個 那個 要不 不要 推薦 "
  + "一個 大家 請問 還是 如果 應該 需要 時間 多久 幾點 適合 好吃 有什 麼好 麼樣 嗎嗎 不會 會不 是不 不是 有哪").split(" "));
const FIELDS = [["name", 6], ["tags", 3], ["city", 3], ["category", 2], ["highlight", 2], ["avoid", 1], ["story", 1]];

// 問題拆成關鍵字：中文取兩字一組、英文取 3 字母以上的字，再加上意圖對應的標籤／城市
export function queryTerms(q) {
  const s = String(q ?? "").toLowerCase();
  const out = new Set();
  for (const run of s.match(/[\u3400-\u9fff]+/g) || []) for (let i = 0; i + 1 < run.length; i++) out.add(run.slice(i, i + 2));
  for (const w of s.match(/[a-z\u00c0-\u024f\d]{3,}/g) || []) if (/\D/.test(w)) out.add(w);
  for (const [re, adds] of INTENTS) if (re.test(s)) adds.forEach((a) => out.add(a));
  STOP.forEach((w) => out.delete(w));
  return [...out];
}

/**
 * 從全部 POI 撈出跟問題最相關的幾筆（名稱命中最重，其次標籤／城市／分類，再來亮點、提醒、故事）。
 * pois 最好已帶 distKm（同分時近的優先）；exclude 放已經列在「附近」的 id。
 */
export function searchPois(pois, question, { limit = 5, exclude = [] } = {}) {
  const terms = queryTerms(question);
  if (!terms.length) return [];
  const skip = new Set(exclude);
  return (pois || [])
    .filter((p) => !skip.has(p.id))
    .map((p) => {
      let score = 0;
      for (const [f, w] of FIELDS) {
        const v = String(Array.isArray(p[f]) ? p[f].join(" ") : p[f] ?? "").toLowerCase();
        if (v) score += w * Math.min(f === "name" ? 6 : 3, terms.filter((t) => v.includes(t)).length);
      }
      return { p, score };
    })
    .filter((x) => x.score >= 3)
    .sort((a, b) => b.score - a.score || (a.p.distKm ?? 0) - (b.p.distKm ?? 0))
    .slice(0, limit)
    .map((x) => x.p);
}

function poiLine(p, withCity) {
  const extra = [
    p.walk_min ? `步行約 ${p.walk_min} 分` : "",
    p.tags?.length ? `標籤：${p.tags.join("、")}` : "",
    p.story ? `故事：${trimEnd(p.story)}` : "",
    p.avoid && p.avoid !== "無特別" ? `提醒：${trimEnd(p.avoid)}` : "",
  ].filter(Boolean).join("；");
  const where = [withCity && p.city, p.category, p.distKm != null && `距離約 ${distText(p.distKm)}`].filter(Boolean).join("，");
  return `- ${p.name}（${where}）：${trimEnd(p.highlight)}${extra ? `；${extra}` : ""}`;
}

// 每段 { lines, drop?, from? }：超過長度時 drop 小的先砍；from "end" 從尾巴砍（附近的點先砍遠的），否則砍最舊的
function fit(parts, max = MAX_PROMPT) {
  const text = () => parts.flatMap((p) => p.lines).join("\n");
  for (const p of parts.filter((x) => x.drop).sort((a, b) => a.drop - b.drop)) {
    while (text().length > max && p.lines.length) {
      if (p.lines.length <= 2) p.lines = [];
      else p.lines.splice(p.from === "end" ? -1 : 1, 1);
    }
  }
  return text().slice(0, max);
}

function contextParts(ctx) {
  const t = ctx.trip;
  const head = [`你是「${t.name}」的隨身導遊，請用繁體中文、白話口語回答（回答會直接轉成語音）。`, ...RULES];
  head.push(`旅程期間：${t.start} 到 ${t.end}（時區 ${t.tz}）。`);
  if (ctx.now) {
    const off = ctx.day && ctx.now.date !== ctx.day.date ? "（今天不在旅程日期內，下面先用行程第一天當參考）" : "";
    head.push(`現在當地時間：${ctx.now.date} ${ctx.now.time}${off}。`);
  }
  head.push(ctx.gps
    ? `使用者目前座標：lat ${ctx.gps.lat.toFixed(5)}, lng ${ctx.gps.lng.toFixed(5)}。`
    : `使用者目前座標：未取得定位${ctx.stay ? `，先當作在今晚住宿「${ctx.stay.name}」附近` : ""}。`);
  if (ctx.gps && ctx.stay) head.push(`今晚住宿：${ctx.stay.name}。`);

  if (ctx.party) {
    const p = ctx.party;
    const who = [p.adults && `大人 ${p.adults} 位`, p.kids && `小孩 ${p.kids} 位`, p.elders && `長輩 ${p.elders} 位`].filter(Boolean);
    head.push(`同行成員：${who.join("、") || "未提供"}${p.wheelchair ? "（有輪椅使用者）" : ""}。`);
    const care = [
      p.elders && "長輩怕久站、爬坡和排長隊，優先有座位、有廁所、少走路的選項",
      p.kids && "小孩要顧到休息、廁所和安全",
      p.wheelchair && "動線要能推輪椅",
    ].filter(Boolean);
    if (care.length) head.push(`照顧重點：${care.join("；")}。`);
  }
  if (ctx.day) {
    head.push(`今天行程（${ctx.day.date} ${ctx.day.title}）：`);
    for (const e of ctx.day.events) head.push(`- ${e.t} ${e.title}${e.note ? `（${e.note}）` : ""}`);
  }

  const parts = [{ lines: head }];
  if (ctx.related?.length) {
    parts.push({ lines: ["跟問題最相關的資料（從全部收錄的點依關鍵字找出，優先用這些回答）：", ...ctx.related.map((p) => poiLine(p, true))] });
  }
  if (ctx.nearby?.length) {
    parts.push({ drop: 3, from: "end", lines: ["附近景點資料（近到遠）：", ...ctx.nearby.map((p) => poiLine(p, false))] });
  }
  if (ctx.others?.length) parts.push({ drop: 1, lines: [`其他收錄的點（較遠）：${ctx.others.map((p) => p.name).join("、")}。`] });
  if (ctx.history?.length) {
    parts.push({ drop: 2, lines: ["剛剛的對話：", ...ctx.history.map((m) => `${m.role === "user" ? "團員" : "導遊"}：${m.text}`)] });
  }
  return parts;
}

export function buildGuidePrompt(ctx, question) {
  return fit([...contextParts(ctx), { lines: [`使用者問題：${question}`, "請直接針對這個問題回答。"] }]);
}

// 「聽導遊介紹」：請 AI 依資料生一段現場口播稿（不先顯示在畫面上，直接轉語音）
export function buildIntroPrompt(ctx, poi) {
  return fit([
    ...contextParts(ctx),
    { lines: [
      `請你現在用台灣領隊在現場帶團的口吻，主動跟團員介紹我們正靠近的「${poi.name}」（距離約 ${distText(poi.distKm)}）。`,
      "第一句就講這個地方最有意思的一件事，不要打招呼或固定開場；接著依資料講小故事、最值得看或吃的亮點，以及一個貼心提醒，照顧到同行的長輩小孩。",
      "像真的在現場講話，80 到 150 字，不要條列。",
    ] },
  ]);
}

// 回答若還是用打招呼的罐頭句開頭（各位大哥大姐、哈囉大家好…），把那一段拿掉；整句都是招呼就原樣留著
const OPENER = /^\s*(?:(?:哈囉|哈啰|嗨|嘿|hello|hi)\s*[，,、！!~～]?\s*)?(?:各位(?:大哥大姐|哥哥姐姐|叔叔阿姨|爸爸媽媽|家人|團員|朋友|貴賓|旅客)?們?|親愛的(?:家人|團員|朋友)們?|大家)?\s*(?:好|午安|早安|晚安)?\s*[，,、！!。~～…:：]+\s*/i;
export function stripOpener(text) {
  const orig = String(text ?? "").trim();
  let t = orig;
  for (let i = 0; i < 3; i++) {
    const n = t.replace(OPENER, "");
    if (n === t) break;
    t = n;
  }
  return t.trim() || orig;
}

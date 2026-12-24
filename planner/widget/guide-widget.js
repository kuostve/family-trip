// 隨身導遊外掛：任何旅遊靜態頁在 </body> 前加兩行就能掛上（不改原頁版面）
//   <link rel="stylesheet" href="./widget/guide-widget.css">
//   <script type="module" src="./widget/guide-widget.js" data-trip="./trips/<旅程>.json"></script>
// data-trip 一定要給（v2 起沒有預設旅程，沒給就顯示「外掛設定缺少旅程」）：JSON 網址（相對本頁），
//   或 "#某id" 讀頁內 <script type="application/json" id="某id">（加密頁用，行程不外露）
// 可選屬性：data-api="https://…workers.dev"（AI 與語音後端，舊名 data-worker 也認；沒設時本機／trycloudflare 打同網站 /api/*，
//   kuostve.github.io 自動打正式 Worker，規則見 js/api-base.js）、data-sw="./sw.js"（註冊離線快取）、
//   data-audio="./audio/"（預錄導覽音檔資料夾，預設就是 ./audio/；設成空字串關掉預錄、一律即時合成）
// 景點介紹先找預錄檔 audio/<旅程 id>/<景點 id>.m4a（網址帶 manifest 的 ?v=<sha 前 8 碼>）：有就直接秒播（不打 /api/chat、/api/tts），
//   沒有（404）或播不出來才退回即時合成
// 所有 DOM 與 class 都在 .tgw-root 底下、前綴 tgw-，localStorage 也只用 tgw- 開頭的鍵
// v2 的畫面：頂部「目前靠近：X」＋中心點提示（GPS／選的區域／今晚住宿）＋「選區域」下拉＋六個切換鈕＋附近清單
//   （每筆只有名稱、距離、走路分鐘、營業徽章，不印亮點與故事；點一筆就是「介紹這裡」），下面是對話。
//   景點的亮點與故事仍只在幕後給 AI 當知識庫、或轉成語音，不印在畫面上。
// 弱網：斷網、飯店 Wi-Fi 登入頁、被限流、後端掛掉時，頂部出現橫幅，問答改用「離線導遊」（附近清單前 3 筆組的固定句型），
//   雲端語音用不了就退到手機內建的中文語音（沒有中文聲音就只顯示文字）
// 頂部兩個小設定（都存 localStorage）：「自動語音」開關（tgw-autospeak，預設開；關掉時點開只定位、回答不自動唸，要聽再按 🔊）、
// 聲線下拉（tgw-voice：Kore／Aoede／Charon，預設 Kore）
import { sortByDistance, formatDistance } from "../js/geo.js";
import { validateTrip } from "../js/schema.js";
import { buildGuidePrompt, buildIntroPrompt, searchPois, stripOpener, askPlaceholder } from "../js/prompt.js";
import { nearestPoi, nearLabel, poiScript, autoIntroLog } from "../js/guide.js";
import { todayInTz, nowInTz, currentDay, currentParty, stayForDay } from "../js/trip.js";
import { VOICES, pickVoice, unlockAudio, stopSpeaking, fetchSpeech, createSpeechCache, playUrl, RECORDED_VOICE, createRecordedAudio, loadAudioVersions } from "../js/tts.js";
import { listenOnce } from "../js/speech-input.js";
import { resolveApiBase } from "../js/api-base.js";
import { WANTS, wantsFromQuestion, nearbyList, areasOf } from "../js/nearby.js";
import { pickCenter, shouldAutoIntro, createRecalcGate, readArea, writeArea } from "../js/center.js";
import { classify, responseLike, retryDelayMs, fetchWithTimeout, dayLimit, bannerText } from "../js/net.js";
import { localAnswer } from "../js/local-answer.js";
import { speakLocal, stopLocal } from "../js/speak.js";

// localStorage／sessionStorage 在 Safari 無痕、封鎖 Cookie 時可能整個拿不到、或寫不進去：包一層永遠不丟錯，
// 壞了就退回記憶體，功能照跑（只是下次開頁面不記得）
function safeStore(name) {
  const mem = new Map();
  let st = null;
  try { st = window[name]; st?.getItem("tgw-probe"); } catch { st = null; }
  return {
    getItem(k) {
      let v = null;
      try { v = st ? st.getItem(k) : null; } catch { /* 讀不到就看記憶體 */ }
      return v ?? (mem.has(k) ? mem.get(k) : null);
    },
    setItem(k, v) { mem.set(k, String(v)); try { st?.setItem(k, String(v)); } catch { /* 寫不進去就只留記憶體 */ } },
    removeItem(k) { mem.delete(k); try { st?.removeItem(k); } catch { /* 同上 */ } },
  };
}
const ls = safeStore("localStorage");
const ss = safeStore("sessionStorage");

const me = document.querySelector('script[src*="guide-widget.js"]');
const tripRef = me?.dataset.trip || "";
const audioDir = me?.dataset.audio ?? "./audio/";
const cfg = {
  trip: !tripRef ? "" : tripRef.startsWith("#") ? tripRef : new URL(tripRef, document.baseURI).href,
  worker: resolveApiBase({
    attr: me?.dataset.api || me?.dataset.worker,
    stored: ls.getItem("tag-worker-url"),
    hostname: location.hostname,
  }),
  sw: me?.dataset.sw,
  audio: audioDir && new URL(audioDir, document.baseURI).href,
};
// 預錄檔網址帶 manifest 的 ?v=<sha 前 8 碼>（重錄就換網址，SW 與瀏覽器快取不會誤拿舊版）；讀不到 manifest 就用不帶版本的網址
const manifestUrl = (tripId) => new URL(`${encodeURIComponent(tripId)}/manifest.json`, cfg.audio).href;
const recorded = cfg.audio ? createRecordedAudio(cfg.audio, { versions: (tripId) => loadAudioVersions(manifestUrl(tripId)) }) : null;

const ROBOT = `<svg class="tgw-robot" viewBox="0 0 48 48" aria-hidden="true">
  <line x1="24" y1="4.5" x2="24" y2="11" stroke="currentColor" stroke-width="3" stroke-linecap="round"/>
  <circle cx="24" cy="5" r="3.2" fill="#F2A497" stroke="currentColor" stroke-width="2"/>
  <rect x="3.5" y="19" width="5" height="10" rx="2.5" fill="#A8D3E6" stroke="currentColor" stroke-width="2"/>
  <rect x="39.5" y="19" width="5" height="10" rx="2.5" fill="#A8D3E6" stroke="currentColor" stroke-width="2"/>
  <rect x="8" y="11" width="32" height="27" rx="10" fill="#fff" stroke="currentColor" stroke-width="3"/>
  <g class="tgw-eyes"><circle cx="18" cy="23" r="3.3" fill="currentColor"/><circle cx="30" cy="23" r="3.3" fill="currentColor"/></g>
  <circle cx="13.5" cy="29.5" r="2.2" fill="#F2A497" opacity=".75"/><circle cx="34.5" cy="29.5" r="2.2" fill="#F2A497" opacity=".75"/>
  <path d="M19 30.5q5 4 10 0" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"/>
</svg>`;

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const INTRO = "🎙 聽導遊介紹";
// 輸入框提示範例跟旅程的同行結構走（資料還沒載到前先用中性的；載到後由 askPh() 換成有長輩問長輩、只有大人問吃的）
const ASK_PH0 = "想問什麼？";
const askPh = () => (S.party ? askPlaceholder(S.party) : ASK_PH0);
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
const CHAT_TIMEOUT_MS = 12000;   // 02 §4.1：前端 12 秒逾時
const TTS_TIMEOUT_MS = 30000;    // 語音合成本來就比較慢，另外給長一點，只防整個卡死
const LOCAL_ANSWER_KINDS = new Set(["offline", "captive", "rate-minute", "rate-day", "server", "timeout"]); // 這些情況問答改用離線導遊
const LOCAL_VOICE_KINDS = new Set(["offline", "captive", "rate-minute", "rate-day", "server", "timeout"]); // 這些情況雲端語音失敗改用手機內建語音
const utcDay = () => new Date().toISOString().slice(0, 10); // Worker 的每日額度用 UTC 日期重置，額度用完的標記也照 UTC
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const withTimeout = (p, ms) => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(Object.assign(new Error(`${ms} ms 內沒有回應`), { name: "TimeoutError" })), ms);
  p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
});
const S = {
  data: null, day: null, party: null, stay: null, gps: null, sorted: [], nearest: null, locating: false,
  guide: { autoIntroKm: 0.3, maxKmFromStay: undefined, cityAliases: {} }, // 之後用 trip.guide 蓋掉
  areas: [], areaId: null,      // 可選的區域、使用者手動選的區域 id
  pick: null, list: [],         // 目前的中心點（pickCenter 結果）、附近清單（nearbyList 結果，陣列上掛 fallback／expandedTo）
  want: new Set(),              // 六個切換鈕目前按下的類別
  geoTried: false, geoDenied: false, watchId: null, watching: false, noteIsHint: false,
  net: null, cool: { chat: 0, tts: 0 }, dayChat: null, dayTts: null, // 網路狀態橫幅、被限流後的冷卻時間、當天額度用完的標記
  pack: null, fromCache: null,  // 離線包進度、行程資料是不是離線快取來的
  playing: null, loading: null, // 正在播／準備中的訊息 id（"intro" 代表頂部大按鈕與附近清單的「介紹這裡」）
  introPoi: null,               // "intro" 目前講的是哪個景點
  sending: false,               // 問題送出、等 AI 回答中（這段時間不再接受新的送出）
  intros: new Map(),            // poi.id → 已生成的介紹稿（重聽不再打 AI）
  auto: ls.getItem("tgw-autospeak") !== "0", // 自動語音：點開自動介紹、回答自動唸
  voice: pickVoice(ls.getItem("tgw-voice")),
};
// 同一段文字＋同一個聲線的語音只合成一次，重聽從記憶體秒播（快取鍵 "聲線|文字"）
const speechKey = (text, voice = S.voice) => `${voice}|${text}`;
const speech = createSpeechCache((key) => {
  const i = key.indexOf("|");
  return withTimeout(fetchSpeech(key.slice(i + 1), { base: cfg.worker, voice: key.slice(0, i) }), TTS_TIMEOUT_MS);
});

/* ── 骨架 ─────────────────────────────── */
const root = document.createElement("div");
root.className = "tgw-root";
root.dataset.api = cfg.worker || "same-origin"; // 給測試與除錯看：實際打哪個後端
root.innerHTML = `
  <div class="tgw-bubble" hidden>
    <button type="button" class="tgw-bubble-txt">嗨，我是隨身導遊！點我，用聲音帶你認識附近</button>
    <button type="button" class="tgw-bubble-x" aria-label="關閉提示">×</button>
  </div>
  <button type="button" class="tgw-fab" aria-label="開啟隨身導遊" aria-expanded="false" aria-controls="tgw-panel">${ROBOT}</button>
  <section class="tgw-panel" id="tgw-panel" role="dialog" aria-label="隨身導遊" hidden>
    <header class="tgw-hd">
      <span class="tgw-hd-ico">${ROBOT}</span>
      <div class="tgw-hd-txt"><h2 class="tgw-h2">隨身導遊</h2><p class="tgw-sub"></p></div>
      <button type="button" class="tgw-x" aria-label="關閉導遊">×</button>
      <div class="tgw-opts">
        <label class="tgw-auto"><input type="checkbox" class="tgw-auto-in" role="switch"><span class="tgw-auto-sw" aria-hidden="true"></span>自動語音</label>
        <select class="tgw-voice" aria-label="導遊聲線">${VOICES.map((v) => `<option value="${v.id}">${v.label}</option>`).join("")}</select>
      </div>
    </header>
    <div class="tgw-body">
      <p class="tgw-net" role="status" hidden></p>
      <div class="tgw-near">
        <p class="tgw-near-txt" role="status">📍 定位中…</p>
        <button type="button" class="tgw-relocate" aria-label="重新定位" title="重新定位">⟳</button>
      </div>
      <p class="tgw-center" role="status" hidden></p>
      <p class="tgw-date-note" hidden></p>
      <p class="tgw-note" role="status"></p>
      <button type="button" class="tgw-intro">${INTRO}</button>
      <label class="tgw-area"><span class="tgw-area-lbl">選區域</span><select class="tgw-area-sel" aria-label="選區域" disabled></select></label>
      <div class="tgw-chips" role="group" aria-label="想找哪一類">${WANTS.map((w) => `<button type="button" class="tgw-chip" data-want="${w}" aria-pressed="false">${w}</button>`).join("")}</div>
      <ul class="tgw-nearby" aria-label="附近的點"></ul>
      <p class="tgw-list-note"></p>
      <p class="tgw-pack" role="status" hidden></p>
      <div class="tgw-log" aria-live="polite"></div>
    </div>
    <form class="tgw-ask">
      <button type="button" class="tgw-mic" aria-label="用說的問導遊" hidden>🎤</button>
      <input class="tgw-in" type="text" name="q" autocomplete="off" enterkeyhint="send"
        placeholder="${ASK_PH0}" aria-label="問導遊">
      <button type="submit" class="tgw-send">送出</button>
    </form>
  </section>`;
document.body.appendChild(root);
const $ = (sel) => root.querySelector(sel);
const fab = $(".tgw-fab"), panel = $(".tgw-panel"), bubble = $(".tgw-bubble");

/* ── 資料 ───────────────────────────── */
// 行程 JSON 走網路優先（SW 3 秒逾時才改拿快取，並在標頭註明 x-tgw-from／x-tgw-cached-at）；
// 頁內內嵌（#id）的旅程不經網路
async function loadTrip() {
  let data;
  if (cfg.trip.startsWith("#")) {
    const el = document.getElementById(cfg.trip.slice(1));
    if (!el) throw new Error(`頁面裡找不到旅程資料 ${cfg.trip}`);
    data = JSON.parse(el.textContent);
  } else {
    const r = await fetch(cfg.trip, { cache: "no-cache" });
    if (!r.ok) throw new Error(`讀不到旅程資料（${r.status}）`);
    S.fromCache = r.headers.get("x-tgw-from") === "cache" ? (r.headers.get("x-tgw-cached-at") || "") : null;
    data = await r.json();
  }
  const v = validateTrip(data);
  if (!v.ok) throw new Error(`旅程資料格式錯誤：${v.errors.slice(0, 2).join("；")}`);
  return data;
}

// 「離線資料（最後更新 12/23 14:05）」：時間用旅程時區，不看手機設定
function stampText(iso, tz) {
  const d = new Date(iso);
  if (!iso || Number.isNaN(d.getTime())) return "";
  try {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: tz, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(d).map((x) => [x.type, x.value]));
    return `${p.month}/${p.day} ${p.hour}:${p.minute}`;
  } catch { return ""; }
}

function note(text = "", warn = false, isHint = false) {
  const n = $(".tgw-note");
  n.textContent = text;
  n.classList.toggle("tgw-warn", warn);
  S.noteIsHint = isHint && Boolean(text);
}

/* ── 網路狀態橫幅 ─────────────────────── */
// 每次失敗都先分類（斷網／飯店登入頁／被限流／後端掛掉／逾時），橫幅與「改用離線導遊」都看分類，不看錯誤文字
let netTimer = 0;
function renderNet() {
  const el = $(".tgw-net"), n = S.net;
  let text = "";
  if (n) {
    const left = n.until ? Math.ceil((n.until - Date.now()) / 1000) : 0;
    if (n.kind === "rate-minute" && left <= 0) { S.net = null; clearInterval(netTimer); }
    else text = bannerText(n.kind === "rate-minute" ? { ...n, retryAfterSec: left } : n);
  }
  el.hidden = !text;
  el.textContent = text;
  el.dataset.kind = text ? S.net.kind : "";
  root.dataset.net = text ? S.net.kind : "";
}
function applyNet(cls) {
  clearInterval(netTimer);
  S.net = cls && bannerText(cls)
    ? { ...cls, until: cls.kind === "rate-minute" ? Date.now() + (Number(cls.retryAfterSec) || 60) * 1000 : 0 }
    : null;
  renderNet();
  if (S.net?.until) netTimer = setInterval(renderNet, 1000); // 倒數 N 秒
}
// 連線正常了：清掉斷網、登入頁、後端不穩的橫幅。「今天額度用完」要留著（隔天才會好）；
// 「N 秒後再問」也留著讓它自己倒數完：問答被擋的同時語音可能還能用，語音成功不代表問答的冷卻結束了
const netOk = () => { if (S.net && S.net.kind !== "rate-day" && S.net.kind !== "rate-minute") applyNet(null); };
const online = () => navigator.onLine !== false;
function dayBanner() { if (S.dayChat?.isLimited(utcDay())) applyNet({ kind: "rate-day" }); else if (!online()) applyNet({ kind: "offline" }); }

/* ── 中心點、附近清單 ─────────────────── */
// 定位結果要帶 accuracy 與時間，pickCenter 才分得出準不準、新不新鮮
const toGps = (pos) => ({ lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: pos.coords.accuracy, at: pos.timestamp || Date.now() });
const gate = createRecalcGate(); // 面板打開時 watchPosition 來一筆就問一次：移動超過 150 m 或隔 60 秒才重算，兩次至少隔 15 秒
const usingGps = () => Boolean(S.pick && S.pick.order <= 2 && S.gps);

function badgeText(open) { return open === "open" ? "有開" : open === "closed" ? "今天休" : "時間未確認"; }

function listNote(list) {
  const km = (n) => `${+Number(n).toFixed(1)}`;
  if (list.fallback === "no-match") return "附近沒有符合的，先列最近的";
  if (list.fallback === "none") return `附近 ${km(list.radiusKm)} km 內沒有收錄的點，可以選別的區域`;
  if (list.expandedTo) return `附近 ${km(S.pick.radiusKm)} km 內沒有，已放寬到 ${km(list.expandedTo)} km`;
  return "";
}

function renderList() {
  if (!S.data || !S.pick) return;
  const c = S.pick.center || S.stay;
  const list = nearbyList(S.data.pois, c, {
    radiusKm: S.pick.radiusKm, limit: 8, want: [...S.want], openAt: nowInTz(S.data.trip.tz), party: S.party,
  });
  S.list = list;
  $(".tgw-nearby").innerHTML = list.map((p) => `
    <li class="tgw-nb-item" data-id="${esc(p.id)}"><button type="button" class="tgw-nb-btn" data-poi="${esc(p.id)}" aria-label="介紹這裡：${esc(p.name)}">
      <span class="tgw-nb-name">${esc(p.name)}</span>
      <span class="tgw-nb-dist">約 ${formatDistance(p.distKm)}${p.coordStatus === "pending_verify" ? "・位置待核" : ""}</span>
      <span class="tgw-nb-walk">走路約 ${p.walkMin} 分</span>
      <span class="tgw-badge" data-open="${esc(p.open)}">${badgeText(p.open)}</span>
    </button></li>`).join("");
  $(".tgw-list-note").textContent = listNote(list);
  syncChips();
  sync();
}

function syncChips() {
  root.querySelectorAll(".tgw-chip").forEach((b) => b.setAttribute("aria-pressed", String(S.want.has(b.dataset.want))));
}

// 依目前的 GPS、手動區域、今晚住宿算出中心點，重排全部景點、重畫清單。回傳是不是從「手動區域」換回 GPS
function recompute() {
  if (!S.data) return;
  // 面板開著而且 watchPosition 在跑時，位置沒變就不會再通知：不能因為「上一筆是兩分鐘前」就當成不新鮮
  const now = S.watching && S.gps ? S.gps.at : Date.now();
  const prev = S.pick;
  const pick = pickCenter({ gps: S.gps, areas: S.areas, manualAreaId: S.areaId, stay: S.stay, maxKmFromStay: S.guide.maxKmFromStay, now });
  S.pick = pick;
  const c = pick.center || S.stay;
  S.sorted = sortByDistance(S.data.pois, c.lat, c.lng); // 最近的點永遠照純距離，不受切換鈕與休息的店影響
  S.nearest = nearestPoi(S.sorted);
  root.dataset.centerKind = pick.kind;
  if (S.geoTried) {
    $(".tgw-near-txt").textContent = `📍 ${nearLabel(S.nearest)}`;
    // 順位 2、4、5 是要提醒使用者的（放 .tgw-note）；順位 1、3 是一般狀態（放 .tgw-center）
    const warn = pick.order === 2 || pick.order === 4 || pick.order === 5;
    const ctr = $(".tgw-center");
    ctr.textContent = warn ? "" : pick.hint;
    ctr.hidden = warn;
    ctr.dataset.kind = pick.kind;
    if (warn) note(pick.hint, true, true);
    else if (prev?.order === 3 && pick.order === 1) note("定位準了，已改用你現在的位置", false, true); // 只提示這一次
    else if (S.noteIsHint) note();
  }
  renderList();
}

/* ── 定位 ─────────────────────────────── */
function setLocating(on) {
  S.locating = on;
  if (on) $(".tgw-near-txt").textContent = "📍 定位中…";
}

// 回傳 Promise：定位成功或退回（區域／住宿）後才 resolve（開視窗時接著自動開講）
function locate() {
  S.geoTried = false;
  if (!("geolocation" in navigator)) { S.geoTried = true; S.gps = null; recompute(); return Promise.resolve(); }
  setLocating(true);
  return new Promise((done) => navigator.geolocation.getCurrentPosition(
    (pos) => {
      S.gps = toGps(pos); S.geoDenied = false; S.geoTried = true;
      gate.check(S.gps, Date.now()); // 記下這次重算的位置與時間，watch 的下一筆才有東西比
      setLocating(false); recompute(); startWatch(); done();
    },
    (err) => {
      S.geoTried = true;
      if (err?.code === 1) { S.geoDenied = true; S.gps = null; } // 權限被拒（iOS Safari 會直接回錯誤）：退到區域或住宿，不卡在「定位中…」
      setLocating(false); recompute(); startWatch(); done();
    },
    { enableHighAccuracy: true, timeout: 10000, maximumAge: 30000 }
  ));
}

// 面板開著才追蹤位置（省電）；關掉就 clearWatch
function startWatch() {
  if (S.watchId != null || S.geoDenied || panel.hidden || !("geolocation" in navigator)) return;
  S.watching = true;
  S.watchId = navigator.geolocation.watchPosition(
    (pos) => {
      S.gps = toGps(pos); S.geoDenied = false; S.geoTried = true;
      if (!gate.check(S.gps, Date.now())) return;
      recompute();
      maybeAutoIntro();
    },
    (err) => {
      if (err?.code !== 1) return; // 暫時抓不到位置：沿用上一筆
      S.geoDenied = true; S.gps = null; stopWatch(); gate.reset(); recompute();
    },
    { enableHighAccuracy: true, maximumAge: 30000 }
  );
}
function stopWatch() {
  if (S.watchId != null) { try { navigator.geolocation.clearWatch(S.watchId); } catch { /* 清不掉也無妨 */ } }
  S.watchId = null;
  S.watching = false;
}

/* ── AI 與語音 ───────────────────────── */
// 問題送出前先看有沒有已知用不了的原因（當天額度用完、冷卻中、沒網路）；真的打出去再分類：
// 伺服器錯或逾時重試一次（隔 2 秒加隨機），還是不行就丟出帶分類的錯，呼叫端改用離線導遊
const aiFail = (cls) => Object.assign(new Error(bannerText(cls) || cls.message || `導遊連線出問題（${cls.status ?? "?"}）`), { cls });
async function askAI(prompt) {
  const today = utcDay();
  if (S.dayChat.isLimited(today)) throw aiFail({ kind: "rate-day" });
  const wait = Math.ceil((S.cool.chat - Date.now()) / 1000);
  if (wait > 0) throw aiFail({ kind: "rate-minute", retryAfterSec: wait });
  for (let attempt = 0; ; attempt++) {
    if (!online()) throw aiFail({ kind: "offline" });
    let r = null, cls;
    try {
      r = await fetchWithTimeout(`${cfg.worker}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ trip: S.data.trip.id, prompt }),
      }, { timeoutMs: CHAT_TIMEOUT_MS });
      cls = await classify(r, { online: online() });
    } catch (e) {
      cls = await classify(e, { online: online() });
    }
    if (cls.kind === "ok") {
      const d = await r.json().catch(() => ({}));
      if (d.reply) { root.dataset.chatModel = d.model || ""; netOk(); return stripOpener(d.reply); }
      cls = { kind: "server", status: r.status }; // 200 卻沒有回答，當成後端出問題
    }
    if ((cls.kind === "server" || cls.kind === "timeout") && attempt === 0) { await sleep(retryDelayMs(attempt)); continue; }
    if (cls.kind === "rate-minute") S.cool.chat = Date.now() + (Number(cls.retryAfterSec) || 60) * 1000;
    if (cls.kind === "rate-day") S.dayChat.mark(today);
    throw aiFail(cls);
  }
}

// 播一段語音：id 是按鈕狀態用的鍵（訊息 id，或頂部大按鈕的 "intro"）；同一個再按一次＝停止，準備中連點不理。
// 已快取的音訊在點擊當下同步開播（iOS 才不會擋）；沒快取才打 /api/tts，拿到後存起來給重聽用。
// audio 是預錄音檔網址：聲線是錄音用的 Kore 時直接播它、不打 /api/tts；播不出來就記成壞檔，改用同一段稿子即時合成。
// 雲端語音用不了（斷網、登入頁、被限流、後端掛掉）就退到手機內建的中文語音；沒有中文聲音就只顯示文字
const canRecord = (audio) => Boolean(audio && recorded?.usable(audio) && S.voice === RECORDED_VOICE);
function say(id, text, audio) {
  if (S.loading === id) return;
  if (S.playing === id) return stop();
  stop();
  if (canRecord(audio)) {
    return play(id, { url: audio, model: "recorded" }, RECORDED_VOICE, () => { recorded.forget(audio); say(id, text); });
  }
  const voice = S.voice, key = speechKey(text, voice);
  const hit = speech.get(key);
  if (hit) return play(id, hit, voice);
  // 已經知道雲端語音用不了：不用白等一次失敗
  if (!online() || S.dayTts.isLimited(utcDay()) || S.cool.tts > Date.now()) return sayLocal(id, text);
  S.loading = id;
  sync();
  speech.load(key).then((a) => {
    if (S.loading !== id) return; // 等待中被按停止或換別則（音訊照樣留在快取）
    S.loading = null;
    netOk();
    play(id, a, voice);
  }, async (e) => {
    if (S.loading !== id) return;
    const cls = await classify(responseLike(e), { online: online() });
    if (S.loading !== id) return;
    S.loading = null;
    if (cls.kind === "rate-minute") S.cool.tts = Date.now() + (Number(cls.retryAfterSec) || 60) * 1000;
    if (cls.kind === "rate-day") S.dayTts.mark(utcDay());
    if (LOCAL_VOICE_KINDS.has(cls.kind)) {
      applyNet(cls);
      sayLocal(id, text);
      return;
    }
    note(`語音暫時出不來：${e.message}`, true);
    sync();
  });
}

function sayLocal(id, text) {
  const r = speakLocal(text, { onEnd: () => { if (S.playing === id) { S.playing = null; sync(); } } });
  if (r.ok) {
    S.playing = id;
    root.dataset.ttsModel = "speechSynthesis";
    root.dataset.ttsVoice = "browser";
    sync();
    return true;
  }
  note(r.reason === "no-zh-voice" ? "這支手機沒有中文語音，只能看文字。"
    : r.reason === "no-synth" ? "這個瀏覽器不能念語音，只能看文字。" : "語音念不出來，只能看文字。", true);
  sync();
  return false;
}

function play(id, a, voice, onFail) {
  S.playing = id;
  root.dataset.ttsModel = a.model;
  root.dataset.ttsVoice = voice;
  sync();
  const onError = onFail && (() => { if (S.playing !== id) return; S.playing = null; onFail(); });
  playUrl(a.url, { onEnd: () => { if (S.playing === id) { S.playing = null; sync(); } }, onError }).then((ok) => {
    if (ok || S.playing !== id) return;
    S.playing = null;
    note("瀏覽器擋下自動播放，按一下 🔊 就會出聲。", true);
    sync();
  });
}

function stop() {
  stopSpeaking();
  stopLocal();
  S.playing = S.loading = null;
  sync();
}

// 介紹一個點（頂部大按鈕＝最近的點；附近清單點一筆＝那一筆）：有預錄音檔就直接秒播（稿子＝錄音用的 poiScript，出現在對話裡）；
// 沒有才走 AI 依附近景點資料生口播稿 → 轉語音播放，稿子同時出現在對話裡。AI 連不上就唸資料裡的故事（只念不印）
async function intro(poi = S.nearest) {
  if (!poi) return;
  if (S.loading === "intro") return;
  if (S.playing === "intro" && S.introPoi === poi.id) return stop();
  stop();
  S.introPoi = poi.id;
  let m = S.intros.get(poi.id);
  if (!m && recorded && S.voice === RECORDED_VOICE) {
    S.loading = "intro";
    sync();
    const audio = await recorded.find(S.data.trip.id, poi);
    if (S.loading !== "intro") return;
    S.loading = null;
    if (audio) {
      m = { id: `r-${poi.id}-${Date.now()}`, role: "bot", title: `介紹：${poi.name}`, text: poiScript(poi), audio };
      S.intros.set(poi.id, m);
      pushMsg(m);
    }
  }
  if (!m) {
    S.loading = "intro";
    sync();
    let text, ai = true;
    try { text = await askAI(buildIntroPrompt(promptCtx(), poi)); }
    catch (e) { if (e.cls) applyNet(e.cls); text = poiScript(poi); ai = false; } // 下次再試 AI
    if (S.loading !== "intro") return;
    S.loading = null;
    m = { id: `i-${poi.id}-${Date.now()}`, role: "bot", title: `介紹：${poi.name}`, text };
    if (ai) { S.intros.set(poi.id, m); pushMsg(m); }
  }
  say("intro", m.text, m.audio);
}

// q 有給（使用者提問）時，除了附近的點，再依問題關鍵字從全部景點撈最相關的幾筆一起給 AI
function promptCtx(q) {
  const c = S.pick?.center || S.stay;
  const near = nearbyList(S.data.pois, c, {
    radiusKm: S.pick?.radiusKm, limit: 5, want: [...S.want], openAt: nowInTz(S.data.trip.tz), party: S.party,
  });
  const nearby = [...near]; // 帶 open、reasons、coordStatus，prompt 要靠它說營業狀態與「位置待核」
  const related = q ? searchPois(S.sorted, q, { exclude: nearby.map((p) => p.id), aliases: S.guide.cityAliases }) : [];
  const used = new Set([...nearby, ...related].map((p) => p.id));
  return {
    trip: S.data.trip, day: S.day, party: S.party, gps: usingGps() ? S.gps : null, stay: S.stay, now: nowInTz(S.data.trip.tz),
    want: [...S.want], nearby, related, others: S.sorted.filter((p) => !used.has(p.id)),
    history: loadChat().filter((m) => m.text && !m.wait && !m.local).slice(-6).map(({ role, text }) => ({ role, text: text.slice(0, 200) })),
  };
}

/* ── 對話紀錄 ───────────────────────── */
const chatKey = () => `tgw-chat-${S.data.trip.id}`;
const loadChat = () => {
  try { return (JSON.parse(ls.getItem(chatKey())) || []).map((m, i) => (m.id ? m : { ...m, id: `old-${i}` })); } catch { return []; }
};
const saveChat = (m) => ls.setItem(chatKey(), JSON.stringify(m.filter((x) => !x.wait).slice(-30)));
function pushMsg(m) {
  const msgs = loadChat();
  msgs.push(m);
  saveChat(msgs);
  renderChat();
}

const playLabel = (id) => (S.loading === id ? "語音準備中" : S.playing === id ? "停止播放" : "播放這段語音");
const playIcon = (id) => (S.loading === id ? `<span class="tgw-spin" aria-hidden="true"></span>` : S.playing === id ? "⏹" : "🔊");

function renderChat() {
  const msgs = loadChat();
  const log = $(".tgw-log");
  log.innerHTML = (msgs.length
    ? msgs.map((m) => m.role === "user"
      ? `<div class="tgw-msg tgw-msg-me"><p class="tgw-msg-txt">${esc(m.text)}</p></div>`
      : `<div class="tgw-msg tgw-msg-bot${m.err ? " tgw-msg-err" : ""}${m.local ? " tgw-msg-local" : ""}" data-id="${esc(m.id)}">
          ${m.title && !m.err ? `<p class="tgw-msg-title">${esc(m.title)}</p>` : ""}
          <p class="tgw-msg-txt">${esc(m.text)}${m.err ? "" : `<button type="button" class="tgw-play" data-play="${esc(m.id)}"></button>`}</p>
        </div>`).join("")
    : `<p class="tgw-hint">按上面的大按鈕聽導遊介紹，或在下面打字、按 🎤 用說的問我。</p>`)
    + (S.sending ? `<div class="tgw-msg tgw-msg-bot tgw-wait"><p class="tgw-msg-txt">導遊想一下…</p></div>` : "");
  log.scrollTop = log.scrollHeight;
  sync();
}

// 依 S.playing／S.loading 更新所有按鈕狀態
function sync() {
  const b = $(".tgw-intro");
  b.textContent = S.loading === "intro" ? "⏳ 導遊準備中…" : S.playing === "intro" && S.introPoi === S.nearest?.id ? "⏹ 停止介紹" : INTRO;
  b.classList.toggle("tgw-on", S.playing === "intro" || S.loading === "intro");
  b.disabled = !S.nearest || S.loading === "intro";
  root.querySelectorAll(".tgw-nb-btn").forEach((n) => {
    n.disabled = S.loading === "intro";
    n.classList.toggle("tgw-on", S.playing === "intro" && S.introPoi === n.dataset.poi);
  });
  root.querySelectorAll(".tgw-play").forEach((p) => {
    const id = p.dataset.play, busy = S.loading === id;
    p.innerHTML = playIcon(id);
    p.setAttribute("aria-label", playLabel(id));
    p.disabled = busy;
    p.setAttribute("aria-busy", String(busy));
    p.classList.toggle("tgw-on", S.playing === id);
  });
  $(".tgw-send").disabled = $(".tgw-mic").disabled = S.sending;
  root.dataset.speaking = S.playing || "";
  root.dataset.sending = S.sending ? "1" : "";
  root.dataset.autospeak = S.auto ? "1" : "0";
  root.dataset.voice = S.voice;
}

async function ask(q) {
  if (S.sending) return false; // 上一題還在等回答：不重複送
  S.sending = true;
  stop();
  note();
  pushMsg({ id: `q-${Date.now()}`, role: "user", text: q });
  // 問句看得出想找哪一類（下雨、小孩、買東西…）：先在畫面列出清單，不用等 AI；AI 回來再補一段口語說明
  const qw = wantsFromQuestion(q);
  if (qw.length) { S.want = new Set(qw); renderList(); }
  const ctx = promptCtx(q);
  ctx.history = ctx.history.slice(0, -1); // 剛 push 的問題本身不重複放進「剛剛的對話」
  renderChat();
  let reply, err = false, local = null;
  try { reply = await askAI(buildGuidePrompt(ctx, q)); }
  catch (e) {
    const cls = e.cls;
    if (cls) applyNet(cls);
    if (cls && LOCAL_ANSWER_KINDS.has(cls.kind)) {
      // 離線導遊：附近清單前 3 筆組的固定句型，標「離線導遊」，不假裝是 AI
      local = localAnswer(q, { items: S.list, want: [...S.want], fallback: S.list.fallback, expandedTo: S.list.expandedTo });
    } else { reply = e.message; err = true; }
  }
  S.sending = false;
  const id = `a-${Date.now()}`;
  if (local) {
    pushMsg({ id, role: "bot", title: local.title, text: local.text, local: true });
    if (S.auto) say(id, local.text);
    return true;
  }
  pushMsg({ id, role: "bot", text: reply, err });
  if (!err && S.auto) say(id, reply); // 自動語音關掉時只顯示文字，要聽再按結尾 🔊
  return true;
}

/* ── 麥克風 ─────────────────────────── */
let rec = null;
function toggleMic() {
  if (rec) return rec.stop();
  if (S.sending) return;
  stop();
  const input = $(".tgw-in"), mic = $(".tgw-mic");
  try {
    rec = listenOnce(SR, {
      onText: (t) => { input.value = t; },
      onSubmit: (q) => { input.value = ""; ask(q); },
      onError: (err) => note(err === "not-allowed" || err === "service-not-allowed"
        ? "麥克風沒開權限（手機要用 https 網址並允許麥克風），先用打字問我。" : `沒聽清楚（${err}），再說一次或用打字。`, true),
      onEnd: () => {
        rec = null;
        mic.classList.remove("tgw-on");
        mic.textContent = "🎤";
        input.placeholder = askPh();
      },
    });
  } catch { rec = null; return note("這個瀏覽器不能用語音輸入，先用打字問我。", true); }
  mic.classList.add("tgw-on");
  mic.textContent = "⏹";
  input.value = "";
  input.placeholder = "聆聽中…請說";
}

/* ── 開關與氣泡 ────────────────────────── */
const bubbleOffKey = "tgw-bubble-off";
function showBubble() {
  bubble.hidden = !S.data || !panel.hidden || ls.getItem(bubbleOffKey) === todayInTz(S.data.trip.tz);
}

const autoIntro = autoIntroLog(ss);
// 自動開講：只有順位 1（GPS 準、新鮮、在旅程範圍內）而且最近的點 ≤ autoIntroKm（預設 300 m）才開；
// 每個景點每次瀏覽只自動開講一次（GPS 在相近兩點間跳也不重講），之後要聽再按大按鈕；自動語音關掉時只定位、不開講
function maybeAutoIntro() {
  if (!S.auto || panel.hidden || !S.nearest || S.playing || S.loading) return;
  if (!shouldAutoIntro({ pick: S.pick, nearest: S.nearest, autoIntroKm: S.guide.autoIntroKm })) return;
  if (autoIntro.has(S.nearest.id)) return;
  autoIntro.add(S.nearest.id);
  intro();
}

async function openPanel() {
  if (S.auto) unlockAudio(); // 點機器人當下先解鎖音訊，定位完自動開講才不會被擋
  panel.hidden = false;
  root.classList.add("tgw-open");
  fab.setAttribute("aria-expanded", "true");
  fab.setAttribute("aria-label", "收起隨身導遊");
  showBubble();
  $(".tgw-x").focus({ preventScroll: true });
  if (!S.data) return;
  renderChat();
  sync();
  if (!S.locating) await locate();
  maybeAutoIntro();
}

function closePanel() {
  stop();
  stopWatch();
  if (rec) rec.abort();
  panel.hidden = true;
  root.classList.remove("tgw-open");
  fab.setAttribute("aria-expanded", "false");
  fab.setAttribute("aria-label", "開啟隨身導遊");
  showBubble();
  fab.focus({ preventScroll: true });
}

fab.addEventListener("click", () => (panel.hidden ? openPanel() : closePanel()));
$(".tgw-x").addEventListener("click", closePanel);
$(".tgw-bubble-txt").addEventListener("click", openPanel);
$(".tgw-bubble-x").addEventListener("click", () => {
  if (S.data) ls.setItem(bubbleOffKey, todayInTz(S.data.trip.tz));
  bubble.hidden = true;
});
root.addEventListener("keydown", (e) => { if (e.key === "Escape" && !panel.hidden) closePanel(); });
$(".tgw-relocate").addEventListener("click", () => { if (!S.locating) { gate.reset(); locate(); } });
$(".tgw-intro").addEventListener("click", () => { unlockAudio(); intro(); });
$(".tgw-nearby").addEventListener("click", (e) => {
  const btn = e.target.closest(".tgw-nb-btn");
  if (!btn || btn.disabled) return;
  const poi = S.list.find((p) => p.id === btn.dataset.poi);
  if (!poi) return;
  unlockAudio();
  intro(poi);
});
$(".tgw-chips").addEventListener("click", (e) => {
  const chip = e.target.closest(".tgw-chip");
  if (!chip || !S.data) return;
  const w = chip.dataset.want;
  if (S.want.has(w)) S.want.delete(w); else S.want.add(w);
  renderList();
});
$(".tgw-area-sel").addEventListener("change", (e) => {
  if (!S.data) return;
  S.areaId = e.currentTarget.value || null;
  writeArea(ls, S.data.trip.id, todayInTz(S.data.trip.tz), S.areaId);
  gate.reset();
  recompute();
  if (S.areaId && S.pick?.order === 1) note("定位很準，先用你現在的位置；選的區域在定位不準時才會用", false, true);
});
panel.addEventListener("click", (e) => {
  const p = e.target.closest(".tgw-play");
  if (!p || p.disabled) return;
  const m = loadChat().find((x) => x.id === p.dataset.play);
  if (!m) return;
  // 沒快取要等網路：先解鎖；有快取或預錄檔 say() 會在這次點擊裡直接開播
  if (!canRecord(m.audio) && !speech.has(speechKey(m.text))) unlockAudio();
  say(m.id, m.text, m.audio);
});
const autoIn = $(".tgw-auto-in"), voiceSel = $(".tgw-voice");
autoIn.checked = S.auto;
voiceSel.value = S.voice;
autoIn.addEventListener("change", () => {
  S.auto = autoIn.checked;
  ls.setItem("tgw-autospeak", S.auto ? "1" : "0");
  // 打開時趁這次點擊解鎖音訊：關著點開導遊（沒解鎖）再打開，之後 🎤 問的回答才不會被 iOS Safari 擋
  if (S.auto) unlockAudio();
  else stop();
  sync();
});
voiceSel.addEventListener("change", () => {
  S.voice = pickVoice(voiceSel.value);
  ls.setItem("tgw-voice", S.voice);
  stop(); // 下一次播放改用新聲線
});
if (SR) {
  $(".tgw-mic").hidden = false;
  $(".tgw-mic").addEventListener("click", toggleMic);
}
$(".tgw-ask").addEventListener("submit", (e) => {
  e.preventDefault();
  const q = e.currentTarget.q.value.trim();
  if (!q || !S.data || S.sending) return;
  e.currentTarget.q.value = "";
  unlockAudio();
  ask(q);
});
// 網路來去：即時切換橫幅（斷網出現、回來就收掉；額度用完的橫幅要留著）
addEventListener("offline", () => applyNet({ kind: "offline" }));
addEventListener("online", () => { if (S.net?.kind === "offline") applyNet(null); dayBanner(); });

/* ── 避開原網頁底部的浮動元件 ───────────────────
   原頁若在右下角有 position:fixed 的東西（地圖抽屜、預覽卡），把機器人往上推，不擋到原頁內容 */
function dodge() {
  root.style.setProperty("--tgw-lift", "0px");
  const r = fab.getBoundingClientRect();
  const pts = [[r.left + r.width / 2, r.top + r.height / 2], [r.left + 4, r.top + 4], [r.right - 4, r.bottom - 4]];
  let lift = 0;
  for (const [x, y] of pts) {
    for (const el of document.elementsFromPoint(x, y)) {
      if (root.contains(el) || el === document.body || el === document.documentElement) continue;
      if (getComputedStyle(el).position !== "fixed") continue;
      lift = Math.max(lift, r.bottom - el.getBoundingClientRect().top + 12);
    }
  }
  const tooTall = lift > innerHeight * 0.6;
  root.classList.toggle("tgw-dodged", tooTall);
  root.style.setProperty("--tgw-lift", `${tooTall ? 0 : Math.round(lift)}px`);
}
let dodgeRaf = 0, dodgeLate = 0;
function queueDodge() {
  if (!dodgeRaf) dodgeRaf = requestAnimationFrame(() => { dodgeRaf = 0; dodge(); });
  clearTimeout(dodgeLate);
  dodgeLate = setTimeout(dodge, 400); // 等原頁的進出場動畫跑完再量一次
}
new MutationObserver((recs) => { if (recs.some((m) => !root.contains(m.target))) queueDodge(); })
  .observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["hidden", "class", "style", "open"] });
addEventListener("resize", queueDodge);

/* ── 離線包進度（SW 預抓預錄音檔時回報）───────── */
function renderPack() {
  const el = $(".tgw-pack"), p = S.pack;
  let text = "";
  if (p?.stop === "low-space") text = "手機剩餘空間不足，先不下載離線包";
  else if (p && Number.isFinite(p.done) && Number.isFinite(p.total) && p.total > 0) {
    text = p.done >= p.total ? `離線包 ${p.done}/${p.total}（沒網路也能聽預錄導覽）` : `離線包 ${p.done}/${p.total}`;
  }
  el.hidden = !text;
  el.textContent = text;
  root.dataset.pack = p && Number.isFinite(p.done) ? `${p.done}/${p.total}` : p?.stop || "";
}
function onSwMessage(e) {
  const m = e.data;
  if (m?.type === "warm-progress" && Number.isFinite(m.done) && Number.isFinite(m.total)) S.pack = { done: m.done, total: m.total };
  else if (m?.type === "warm-stop") S.pack = { stop: m.reason };
  else return;
  renderPack();
}

/* ── 啟動 ─────────────────────────────── */
function fillAreas() {
  const sel = $(".tgw-area-sel");
  sel.innerHTML = `<option value="">（用定位或今晚住宿）</option>${S.areas.map((a) => `<option value="${esc(a.id)}">${esc(a.name)}</option>`).join("")}`;
  sel.disabled = !S.areas.length;
  sel.value = S.areaId || "";
}

async function boot() {
  sync();
  try { speechSynthesis?.getVoices?.(); } catch { /* 先暖機：Chrome 的中文聲音清單要第一次呼叫後才開始載入 */ }
  if (!cfg.trip) {
    $(".tgw-near-txt").textContent = "外掛設定缺少旅程（<script> 要加 data-trip）";
    return;
  }
  try {
    S.data = await loadTrip();
  } catch (e) {
    $(".tgw-near-txt").textContent = `導遊資料沒載到：${e.message}`;
    sync();
    return;
  }
  const trip = S.data.trip;
  const today = todayInTz(trip.tz);
  S.day = currentDay(S.data, today);
  S.party = currentParty(S.data, today);
  $(".tgw-in").placeholder = askPh();
  S.stay = stayForDay(S.data, S.day);
  const g = trip.guide || {};
  S.guide = {
    autoIntroKm: Number.isFinite(g.autoIntroKm) && g.autoIntroKm >= 0 ? g.autoIntroKm : 0.3,
    maxKmFromStay: Number.isFinite(g.maxKmFromStay) ? g.maxKmFromStay : undefined, // 沒設就不判斷「還不在旅程範圍」
    cityAliases: g.cityAliases && typeof g.cityAliases === "object" ? g.cityAliases : {},
  };
  S.areas = areasOf(S.data);
  const saved = readArea(ls, trip.id, today);
  S.areaId = S.areas.some((a) => a.id === saved) ? saved : null; // 旅程資料換版、舊 id 對不到就當沒選
  S.dayChat = dayLimit(ls, trip.id);
  S.dayTts = dayLimit(ls, `${trip.id}-tts`);
  fillAreas();
  const stamp = S.fromCache != null ? stampText(S.fromCache, trip.tz) : "";
  $(".tgw-sub").textContent = S.fromCache != null ? `${trip.name}・離線資料${stamp ? `（最後更新 ${stamp}）` : ""}` : trip.name;
  root.dataset.tripFrom = S.fromCache != null ? "cache" : "net";
  // 旅程日期外（出發前、回國後）：照舊用第一天的住宿，但要寫清楚，不然「今晚住宿」會讓人誤會
  const dn = $(".tgw-date-note");
  const where = today < trip.start ? "旅程還沒開始" : today > trip.end ? "旅程已經結束" : "";
  dn.textContent = where ? `${where}，「今晚住宿」先用第一天的 ${S.stay.name}` : "";
  dn.hidden = !where;
  recompute();
  dayBanner();
  sync();
  showBubble();
  dodge();
  if (!panel.hidden) openPanel(); // 資料還沒到就被點開的情況
  if (cfg.sw && "serviceWorker" in navigator && location.protocol !== "file:") {
    // 註冊好就請 SW 照 audio/<旅程>/manifest.json 背景預抓預錄音檔（進度會傳回來），沒聽過的景點離線也能秒播
    navigator.serviceWorker.addEventListener("message", onSwMessage);
    navigator.serviceWorker.register(new URL(cfg.sw, document.baseURI))
      .then(() => navigator.serviceWorker.ready)
      .then((r) => { if (cfg.audio) r.active?.postMessage({ type: "warm-audio", manifest: manifestUrl(trip.id) }); })
      .catch(() => {});
  }
}

boot();

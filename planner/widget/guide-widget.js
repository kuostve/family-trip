// 隨身導遊外掛：任何旅遊靜態頁在 </body> 前加兩行就能掛上（不改原頁版面）
//   <link rel="stylesheet" href="./widget/guide-widget.css">
//   <script type="module" src="./widget/guide-widget.js" data-trip="./trips/<旅程>.json"></script>
// 可選屬性：data-api="https://…workers.dev"（AI 與語音後端，舊名 data-worker 也認；沒設時本機／trycloudflare 打同網站 /api/*，
//   kuostve.github.io 自動打正式 Worker，規則見 js/api-base.js）、data-sw="./sw.js"（註冊離線快取）、
//   data-audio="./audio/"（預錄導覽音檔資料夾，預設就是 ./audio/；設成空字串關掉預錄、一律即時合成）
// 景點介紹先找預錄檔 audio/<旅程 id>/<景點 id>.m4a：有就直接秒播（不打 /api/chat、/api/tts），沒有（404）或播不出來才退回即時合成
// data-trip 可以是 JSON 網址（相對本頁），或 "#某id" 讀頁內 <script type="application/json" id="某id">（加密頁用，行程不外露）
// 所有 DOM 與 class 都在 .tgw-root 底下、前綴 tgw-，localStorage 也只用 tgw- 開頭的鍵
// 純對話式語音導遊：旅程 JSON 的景點只在幕後拿來比對 GPS、當 AI 的知識庫，不把清單或稿子印在畫面上
// 頂部兩個小設定（都存 localStorage）：「自動語音」開關（tgw-autospeak，預設開；關掉時點開只定位、回答不自動唸，要聽再按 🔊）、
// 聲線下拉（tgw-voice：Kore／Aoede／Charon，預設 Kore）
import { sortByDistance } from "../js/geo.js";
import { validateTrip } from "../js/schema.js";
import { buildGuidePrompt, buildIntroPrompt, searchPois, stripOpener } from "../js/prompt.js";
import { nearestPoi, nearLabel, poiScript, autoIntroLog } from "../js/guide.js";
import { todayInTz, currentDay, currentParty, stayForDay } from "../js/trip.js";
import { VOICES, pickVoice, unlockAudio, stopSpeaking, fetchSpeech, createSpeechCache, playUrl, RECORDED_VOICE, createRecordedAudio } from "../js/tts.js";
import { listenOnce } from "../js/speech-input.js";
import { resolveApiBase } from "../js/api-base.js";

const me = document.querySelector('script[src*="guide-widget.js"]');
const tripRef = me?.dataset.trip || "./trips/nanyang.json";
const audioDir = me?.dataset.audio ?? "./audio/";
const cfg = {
  trip: tripRef.startsWith("#") ? tripRef : new URL(tripRef, document.baseURI).href,
  worker: resolveApiBase({
    attr: me?.dataset.api || me?.dataset.worker,
    stored: localStorage.getItem("tag-worker-url"),
    hostname: location.hostname,
  }),
  sw: me?.dataset.sw,
  audio: audioDir && new URL(audioDir, document.baseURI).href,
};
const recorded = cfg.audio ? createRecordedAudio(cfg.audio) : null;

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
const ASK_PH = "想問什麼？例如：長輩走得動嗎？";
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
const S = {
  data: null, day: null, party: null, stay: null, gps: null, sorted: [], nearest: null, located: false, locating: false,
  playing: null, loading: null, // 正在播／準備中的訊息 id（"intro" 代表頂部大按鈕）
  sending: false,               // 問題送出、等 AI 回答中（這段時間不再接受新的送出）
  intros: new Map(),            // poi.id → 已生成的介紹稿（重聽不再打 AI）
  auto: localStorage.getItem("tgw-autospeak") !== "0", // 自動語音：點開自動介紹、回答自動唸
  voice: pickVoice(localStorage.getItem("tgw-voice")),
};
// 同一段文字＋同一個聲線的語音只合成一次，重聽從記憶體秒播（快取鍵 "聲線|文字"）
const speechKey = (text, voice = S.voice) => `${voice}|${text}`;
const speech = createSpeechCache((key) => {
  const i = key.indexOf("|");
  return fetchSpeech(key.slice(i + 1), { base: cfg.worker, voice: key.slice(0, i) });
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
      <div class="tgw-near">
        <p class="tgw-near-txt" role="status">📍 定位中…</p>
        <button type="button" class="tgw-relocate" aria-label="重新定位" title="重新定位">⟳</button>
      </div>
      <p class="tgw-note" role="status"></p>
      <button type="button" class="tgw-intro">${INTRO}</button>
      <div class="tgw-log" aria-live="polite"></div>
    </div>
    <form class="tgw-ask">
      <button type="button" class="tgw-mic" aria-label="用說的問導遊" hidden>🎤</button>
      <input class="tgw-in" type="text" name="q" autocomplete="off" enterkeyhint="send"
        placeholder="${ASK_PH}" aria-label="問導遊">
      <button type="submit" class="tgw-send">送出</button>
    </form>
  </section>`;
document.body.appendChild(root);
const $ = (sel) => root.querySelector(sel);
const fab = $(".tgw-fab"), panel = $(".tgw-panel"), bubble = $(".tgw-bubble");

/* ── 資料與定位 ───────────────────────── */
async function loadTrip() {
  let data;
  if (cfg.trip.startsWith("#")) {
    const el = document.getElementById(cfg.trip.slice(1));
    if (!el) throw new Error(`頁面裡找不到旅程資料 ${cfg.trip}`);
    data = JSON.parse(el.textContent);
  } else {
    const r = await fetch(cfg.trip, { cache: "no-cache" });
    if (!r.ok) throw new Error(`讀不到旅程資料（${r.status}）`);
    data = await r.json();
  }
  const v = validateTrip(data);
  if (!v.ok) throw new Error(`旅程資料格式錯誤：${v.errors.slice(0, 2).join("；")}`);
  return data;
}

function note(text = "", warn = false) {
  const n = $(".tgw-note");
  n.textContent = text;
  n.classList.toggle("tgw-warn", warn);
}

function setCenter(c, fromGps) {
  S.located = fromGps;
  S.sorted = sortByDistance(S.data.pois, c.lat, c.lng);
  S.nearest = nearestPoi(S.sorted);
  $(".tgw-near-txt").textContent = `📍 ${nearLabel(S.nearest)}`;
  sync();
  note(fromGps ? "" : `沒拿到定位，先用今晚住宿 ${S.stay.name} 附近估算`, !fromGps);
}

// 回傳 Promise：定位成功或退回住宿後才 resolve（開視窗時接著自動開講）
function locate() {
  if (!("geolocation" in navigator)) { setCenter(S.gps || S.stay, Boolean(S.gps)); return Promise.resolve(); }
  S.locating = true;
  $(".tgw-near-txt").textContent = "📍 定位中…";
  return new Promise((done) => navigator.geolocation.getCurrentPosition(
    (pos) => { S.gps = { lat: pos.coords.latitude, lng: pos.coords.longitude }; setCenter(S.gps, true); S.locating = false; done(); },
    () => { setCenter(S.gps || S.stay, Boolean(S.gps)); S.locating = false; done(); },
    { enableHighAccuracy: true, timeout: 10000, maximumAge: 30000 }
  ));
}

function nowInTz(tz) {
  let time;
  try { time = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date()); }
  catch { time = new Date().toTimeString().slice(0, 5); }
  return { date: todayInTz(tz), time };
}

// q 有給（使用者提問）時，除了最近 5 筆，再依問題關鍵字從全部景點撈最相關的幾筆一起給 AI
function promptCtx(q) {
  const nearby = S.sorted.slice(0, 5);
  const related = q ? searchPois(S.sorted, q, { exclude: nearby.map((p) => p.id) }) : [];
  const used = new Set([...nearby, ...related].map((p) => p.id));
  return {
    trip: S.data.trip, day: S.day, party: S.party, gps: S.located ? S.gps : null, stay: S.stay, now: nowInTz(S.data.trip.tz),
    nearby, related, others: S.sorted.filter((p) => !used.has(p.id)),
    history: loadChat().filter((m) => m.text && !m.wait).slice(-6).map(({ role, text }) => ({ role, text: text.slice(0, 200) })),
  };
}

/* ── AI 與語音 ───────────────────────── */
const offline = (e) => /fetch|network|failed/i.test(e?.message || ""); // Chrome「Failed to fetch」、iOS Safari「Load failed」
async function askAI(prompt) {
  const r = await fetch(`${cfg.worker}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ trip: S.data.trip.id, prompt }),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.reply) throw new Error(d.error || `導遊連線出問題（${r.status}）`);
  root.dataset.chatModel = d.model || "";
  return stripOpener(d.reply);
}

// 播一段語音：id 是按鈕狀態用的鍵（訊息 id，或頂部大按鈕的 "intro"）；同一個再按一次＝停止，準備中連點不理。
// 已快取的音訊在點擊當下同步開播（iOS 才不會擋）；沒快取才打 /api/tts，拿到後存起來給重聽用。
// audio 是預錄音檔網址：聲線是錄音用的 Kore 時直接播它、不打 /api/tts；播不出來就記成壞檔，改用同一段稿子即時合成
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
  S.loading = id;
  sync();
  speech.load(key).then((a) => {
    if (S.loading !== id) return; // 等待中被按停止或換別則（音訊照樣留在快取）
    S.loading = null;
    play(id, a, voice);
  }, (e) => {
    if (S.loading !== id) return;
    S.loading = null;
    note(`語音暫時出不來：${offline(e) ? "網路不通，有訊號再按一次" : e.message}`, true);
    sync();
  });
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
  S.playing = S.loading = null;
  sync();
}

// 頂部大按鈕：有預錄音檔就直接秒播（稿子＝錄音用的 poiScript，出現在對話裡）；
// 沒有才走 AI 依附近景點資料生口播稿 → 轉語音播放，稿子同時出現在對話裡
async function intro() {
  if (S.loading === "intro") return;
  if (S.playing === "intro") return stop();
  const poi = S.nearest;
  if (!poi) return;
  stop();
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
    catch { text = poiScript(poi); ai = false; } // AI 連不上就唸資料裡的故事（只念不印，下次再試 AI）
    if (S.loading !== "intro") return;
    S.loading = null;
    m = { id: `i-${poi.id}-${Date.now()}`, role: "bot", title: `介紹：${poi.name}`, text };
    if (ai) { S.intros.set(poi.id, m); pushMsg(m); }
  }
  say("intro", m.text, m.audio);
}

/* ── 對話紀錄 ───────────────────────── */
const chatKey = () => `tgw-chat-${S.data.trip.id}`;
const loadChat = () => {
  try { return (JSON.parse(localStorage.getItem(chatKey())) || []).map((m, i) => (m.id ? m : { ...m, id: `old-${i}` })); } catch { return []; }
};
const saveChat = (m) => localStorage.setItem(chatKey(), JSON.stringify(m.filter((x) => !x.wait).slice(-30)));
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
      : `<div class="tgw-msg tgw-msg-bot${m.err ? " tgw-msg-err" : ""}" data-id="${esc(m.id)}">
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
  b.textContent = S.loading === "intro" ? "⏳ 導遊準備中…" : S.playing === "intro" ? "⏹ 停止介紹" : INTRO;
  b.classList.toggle("tgw-on", S.playing === "intro" || S.loading === "intro");
  b.disabled = !S.nearest || S.loading === "intro";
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
  const ctx = promptCtx(q);
  ctx.history = ctx.history.slice(0, -1); // 剛 push 的問題本身不重複放進「剛剛的對話」
  renderChat();
  let reply, err = false;
  try { reply = await askAI(buildGuidePrompt(ctx, q)); }
  catch (e) { reply = offline(e) ? "導遊暫時連不上線（後端沒開或網路不通），晚點再問我。" : e.message; err = true; }
  S.sending = false;
  const id = `a-${Date.now()}`;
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
        input.placeholder = ASK_PH;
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
  bubble.hidden = !S.data || !panel.hidden || localStorage.getItem(bubbleOffKey) === todayInTz(S.data.trip.tz);
}

const autoIntro = autoIntroLog(sessionStorage);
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
  // 每個景點每次瀏覽只自動開講一次（GPS 在相近兩點間跳也不重講），之後要聽再按大按鈕；自動語音關掉時只定位、不開講
  if (S.auto && !panel.hidden && S.nearest && !autoIntro.has(S.nearest.id) && !S.playing && !S.loading) {
    autoIntro.add(S.nearest.id);
    intro();
  }
}

function closePanel() {
  stop();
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
  if (S.data) localStorage.setItem(bubbleOffKey, todayInTz(S.data.trip.tz));
  bubble.hidden = true;
});
root.addEventListener("keydown", (e) => { if (e.key === "Escape" && !panel.hidden) closePanel(); });
$(".tgw-relocate").addEventListener("click", () => { if (!S.locating) locate(); });
$(".tgw-intro").addEventListener("click", () => { unlockAudio(); intro(); });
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
  localStorage.setItem("tgw-autospeak", S.auto ? "1" : "0");
  // 打開時趁這次點擊解鎖音訊：關著點開導遊（沒解鎖）再打開，之後 🎤 問的回答才不會被 iOS Safari 擋
  if (S.auto) unlockAudio();
  else stop();
  sync();
});
voiceSel.addEventListener("change", () => {
  S.voice = pickVoice(voiceSel.value);
  localStorage.setItem("tgw-voice", S.voice);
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

/* ── 啟動 ─────────────────────────────── */
async function boot() {
  sync();
  try {
    S.data = await loadTrip();
  } catch (e) {
    $(".tgw-near-txt").textContent = `導遊資料沒載到：${e.message}`;
    sync();
    return;
  }
  const today = todayInTz(S.data.trip.tz);
  S.day = currentDay(S.data, today);
  S.party = currentParty(S.data, today);
  S.stay = stayForDay(S.data, S.day);
  $(".tgw-sub").textContent = S.data.trip.name;
  S.sorted = sortByDistance(S.data.pois, S.stay.lat, S.stay.lng);
  S.nearest = nearestPoi(S.sorted);
  sync();
  showBubble();
  dodge();
  if (!panel.hidden) openPanel(); // 資料還沒到就被點開的情況
  if (cfg.sw && "serviceWorker" in navigator && location.protocol !== "file:") {
    // 註冊好就請 SW 照 audio/<旅程>/manifest.json 背景預抓預錄音檔，沒聽過的景點離線也能秒播
    const manifest = cfg.audio && new URL(`${encodeURIComponent(S.data.trip.id)}/manifest.json`, cfg.audio).href;
    navigator.serviceWorker.register(new URL(cfg.sw, document.baseURI))
      .then(() => navigator.serviceWorker.ready)
      .then((r) => { if (manifest) r.active?.postMessage({ type: "warm-audio", manifest }); })
      .catch(() => {});
  }
}

boot();

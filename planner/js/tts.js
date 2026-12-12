// 真人導遊語音：打 POST /api/tts（預設 Google Gemini TTS，聲線 Kore／Aoede／Charon 可選、預設 Kore），回傳音訊播放。
// 不用瀏覽器 speechSynthesis（聲音太機械）。全程共用同一個 <audio>：使用者點擊當下先 unlockAudio()，
// 之後等 AI 回覆幾秒再播也不會被 iOS／Chrome 的自動播放限制擋掉。
// 同一段文字的音訊只合成一次：createSpeechCache 把 Blob URL 留在記憶體，重聽直接秒播、不再打 /api/tts。
export const VOICE = "Kore";
// 下拉選單的選項（值要跟 Worker 的 VOICES 白名單一致）
export const VOICES = [
  { id: "Kore", label: "Kore（親切女）" },
  { id: "Aoede", label: "Aoede（溫柔女）" },
  { id: "Charon", label: "Charon（沉穩男）" },
];
export const pickVoice = (v) => (VOICES.some((x) => x.id === v) ? v : VOICE);

let player = null;
let cur = null; // 目前這段的回呼 { onEnd, onError }
let silentUrl = null;

// 60ms 的無聲 WAV（真的有取樣點；0 長度的 WAV 在 iOS 會被當成壞檔，解不了鎖）
function silentWav(ms = 60, rate = 8000) {
  const n = (rate * ms) / 1000;
  const buf = new Uint8Array(44 + n * 2);
  const v = new DataView(buf.buffer);
  const str = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); str(8, "WAVE");
  str(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, "data"); v.setUint32(40, n * 2, true);
  return buf;
}

// 結束／錯誤事件只認「目前這段」：換音源後晚到的舊事件（ended 已重設、error 已清空）一律不理，
// 不然會把剛開始播的新段落誤判成播完。音檔壞掉（error）時有給 onError 就叫 onError，沒給就當播完
function done(kind) {
  const c = cur;
  cur = null;
  if (c) (kind === "error" && c.onError ? c.onError : c.onEnd)();
}

function getPlayer() {
  if (!player) {
    player = new Audio();
    player.preload = "auto";
    player.addEventListener("ended", () => { if (player.ended) done("end"); });
    player.addEventListener("error", () => { if (player.error) done("error"); });
  }
  return player;
}

// 在 click／submit 事件裡同步呼叫，替之後的非同步播放「解鎖」；正在播就不打斷
export function unlockAudio() {
  const p = getPlayer();
  if (cur) return;
  silentUrl ||= URL.createObjectURL(new Blob([silentWav()], { type: "audio/wav" }));
  p.src = silentUrl;
  p.play()?.catch?.(() => {});
}

export function stopSpeaking() {
  cur = null;
  if (player) player.pause();
}

export async function fetchSpeech(text, { base = "", voice = VOICE } = {}) {
  const r = await fetch(`${base}/api/tts`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: String(text).slice(0, 2000), voice: pickVoice(voice) }),
  });
  if (!r.ok) {
    const d = await r.json().catch(() => ({}));
    throw new Error(d.error || `語音服務回 ${r.status}`);
  }
  const blob = await r.blob();
  if (!blob.size || !/^audio\//.test(blob.type || "audio/wav")) throw new Error("語音格式不對");
  return { blob, model: r.headers.get("X-TTS-Model") || r.headers.get("X-TTS-Engine") || "" };
}

/**
 * 音訊快取：同一段文字只打一次 /api/tts。
 * get(text) 同步拿已快取的 { url, blob, model }；load(text) 沒有就去拿，同時間重複呼叫共用同一個請求；
 * 失敗不快取（下次重試）。超過 max 段時丟掉最久沒用的並釋放 Blob URL。
 */
export function createSpeechCache(fetcher, { max = 40, createUrl = (b) => URL.createObjectURL(b), revokeUrl = (u) => URL.revokeObjectURL(u) } = {}) {
  const hits = new Map();
  const inflight = new Map();
  const get = (text) => {
    const a = hits.get(text);
    if (a) { hits.delete(text); hits.set(text, a); }
    return a;
  };
  function load(text) {
    const a = get(text);
    if (a) return Promise.resolve(a);
    if (inflight.has(text)) return inflight.get(text);
    const job = Promise.resolve().then(() => fetcher(text)).then(({ blob, model = "" }) => {
      const entry = { url: createUrl(blob), blob, model };
      hits.set(text, entry);
      while (hits.size > max) {
        const [k, old] = hits.entries().next().value;
        hits.delete(k);
        revokeUrl(old.url);
      }
      return entry;
    }).finally(() => inflight.delete(text));
    inflight.set(text, job);
    return job;
  }
  return { get, load, has: (text) => hits.has(text), loading: (text) => inflight.has(text), get size() { return hits.size; } };
}

/**
 * 播一段音訊（快取的 Blob URL 或預錄音檔網址）。要在點擊當下同步呼叫才不會被 iOS 擋。
 * onError：音檔本身壞掉或讀不到（不是被瀏覽器擋自動播放）時叫，給呼叫端退回即時合成
 * @returns {Promise<boolean>} 有真的開始播才回 true
 */
export function playUrl(url, { onEnd = () => {}, onError } = {}) {
  const p = getPlayer();
  cur = null;
  p.src = url;
  const c = (cur = { onEnd, onError });
  return Promise.resolve(p.play()).then(() => true, (e) => {
    if (cur !== c) return false;
    cur = null;
    if (onError && e?.name !== "NotAllowedError") onError();
    return false;
  });
}

/* ── 預錄導覽音檔：有錄好的就秒播，完全不打 /api/tts ──────────
   放在 audio/<旅程 id>/<景點 id>.m4a（scripts/build-audio.mjs 用 Kore 錄 poiScript 稿）；
   景點 JSON 可用 audio 欄位指定別的檔名（例 "sg-maxwell.mp3"，相對 audio/<旅程 id>/）。
   base 用頁面相對網址解析，GitHub Pages 子路徑（/family-trip/planner/）也對得上 */
export const RECORDED_VOICE = "Kore";

export function recordedUrl(base, tripId, poi) {
  const dir = new URL(`${encodeURIComponent(tripId)}/`, base);
  return new URL(poi.audio || `${encodeURIComponent(poi.id)}.m4a`, dir).href;
}

// HEAD 一下：200 而且是音訊才算有（GitHub Pages 找不到回 404 HTML）；3 秒沒回當作沒有
export async function probeAudio(url) {
  const r = await fetch(url, { method: "HEAD", cache: "no-cache", signal: AbortSignal.timeout?.(3000) });
  return r.ok && /^audio\//.test(r.headers.get("content-type") || "audio/");
}

/**
 * find(tripId, poi) → 有預錄檔回網址，沒有回 null。同一個網址只問一次（網路斷掉不記，下次再問）；
 * forget(url)：播放失敗的檔記成壞的，之後改走即時合成；usable(url)：沒被記成壞的
 */
export function createRecordedAudio(base, { probe = probeAudio } = {}) {
  const known = new Map();
  const bad = new Set();
  function find(tripId, poi) {
    const url = recordedUrl(base, tripId, poi);
    if (bad.has(url)) return Promise.resolve(null);
    if (!known.has(url)) {
      known.set(url, Promise.resolve().then(() => probe(url)).catch(() => { known.delete(url); return false; }));
    }
    return known.get(url).then((ok) => (ok && !bad.has(url) ? url : null));
  }
  return { find, forget: (url) => bad.add(url), usable: (url) => !bad.has(url) };
}

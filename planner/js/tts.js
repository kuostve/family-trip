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
let endCb = null;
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
// 不然會把剛開始播的新段落誤判成播完
function done() {
  const cb = endCb;
  endCb = null;
  if (cb) cb();
}

function getPlayer() {
  if (!player) {
    player = new Audio();
    player.preload = "auto";
    player.addEventListener("ended", () => { if (player.ended) done(); });
    player.addEventListener("error", () => { if (player.error) done(); });
  }
  return player;
}

// 在 click／submit 事件裡同步呼叫，替之後的非同步播放「解鎖」；正在播就不打斷
export function unlockAudio() {
  const p = getPlayer();
  if (endCb) return;
  silentUrl ||= URL.createObjectURL(new Blob([silentWav()], { type: "audio/wav" }));
  p.src = silentUrl;
  p.play()?.catch?.(() => {});
}

export function stopSpeaking() {
  endCb = null;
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
 * 播一段已快取的音訊（Blob URL）。要在點擊當下同步呼叫才不會被 iOS 擋。
 * @returns {Promise<boolean>} 有真的開始播才回 true
 */
export function playUrl(url, { onEnd } = {}) {
  const p = getPlayer();
  endCb = null;
  p.src = url;
  const cb = (endCb = onEnd || (() => {}));
  return Promise.resolve(p.play()).then(() => true, () => {
    if (endCb === cb) endCb = null;
    return false;
  });
}

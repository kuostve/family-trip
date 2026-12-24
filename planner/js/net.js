// 弱網與錯誤分類：把 fetch 的結果（Response 或丟出來的 Error）分成幾種情況，畫面才知道要顯示什麼、要不要改用離線導遊。
// 純函式、不碰 DOM；fetch、隨機數都可以注入，測試才固定得住。
// 新舊 Worker 都要能判斷：新 Worker 的 429 有 code 與 Retry-After；舊 Worker 沒有，只能靠 error 字串猜。

const DAY_CODES = new Set(["rate_day", "budget", "tts_chars"]);
const RATE_MINUTE_MAX_SEC = 120; // Retry-After 超過這個秒數，當成「今天額度用完」
const DEFAULT_WAIT_SEC = 60;

// 只留有值的欄位，結果物件才乾淨（toStrictEqual 也好比）
const pack = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

const header = (res, name) => {
  try { return res?.headers?.get?.(name) ?? null; } catch { return null; }
};

// Retry-After 只認整數秒；HTTP 日期格式、小數、負數、亂碼都當沒給（Worker 只會回整數）
function retryAfterOf(res) {
  const raw = header(res, "Retry-After");
  if (raw == null || !/^\s*\d+\s*$/.test(String(raw))) return null;
  return Math.max(1, Number(raw));
}

// 讀 body 看是不是 JSON；用 clone，呼叫端之後還能自己讀。沒有 clone 的假物件就直接讀。
// body 已被讀過（bodyUsed）就不判斷，回 { skipped: true }
async function readJson(res) {
  if (res?.bodyUsed || (typeof res.text !== "function" && typeof res.json !== "function")) return { skipped: true };
  try {
    const src = typeof res.clone === "function" ? res.clone() : res;
    if (typeof src.text === "function") return { ok: true, value: JSON.parse(await src.text()) };
    if (typeof src.json === "function") return { ok: true, value: await src.json() };
  } catch { /* 不是 JSON、或讀不出來 */ }
  return { ok: false };
}

const asObj = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});

function classifyError(err) {
  const name = String(err?.name || "");
  const message = String(err?.message || "");
  if (name === "TimeoutError" || name === "AbortError") return { kind: "timeout", message: message || undefined };
  // Chrome「Failed to fetch」、iOS Safari「Load failed」、Firefox「NetworkError when attempting to fetch resource」都是 TypeError
  if (err instanceof TypeError || name === "TypeError") return { kind: "offline", message: message || undefined };
  // 舊版 offline() 的字串比對，留作最後防線（不是 TypeError 但訊息像斷線）
  if (/fetch|network|failed/i.test(message)) return { kind: "offline", message };
  return { kind: "client", message: message || undefined };
}

async function classify429(res) {
  const status = res.status;
  const wait = retryAfterOf(res);
  const body = await readJson(res);
  const d = body.ok ? asObj(body.value) : {};
  const code = typeof d.code === "string" ? d.code : undefined;
  const message = typeof d.error === "string" ? d.error : undefined;
  const minute = () => pack({ kind: "rate-minute", status, retryAfterSec: wait ?? DEFAULT_WAIT_SEC, code, message });
  const day = () => pack({ kind: "rate-day", status, retryAfterSec: wait ?? undefined, code, message });

  // 1. 新 Worker 的 code 最準。rate_day 在 UTC 午夜前幾十秒也可能 Retry-After ≤ 120，所以 code 要排在標頭前面
  if (DAY_CODES.has(code)) return day();
  if (code === "rate_minute") return minute();
  // 2. 舊 Worker：沒有 code，靠文案。「今天」優先（每日額度那句同時可能帶「休息一下」）
  if (message && message.includes("今天")) return day();
  // 3. 標頭（body 不是 JSON、或 JSON 裡沒有可用文案時也走這裡）
  if (wait != null) return wait > RATE_MINUTE_MAX_SEC ? day() : minute();
  // 4. 已知限制：舊 Worker 的每日上限文案是「休息一下再問（已達每分鐘或每日上限）」，沒有「今天」，
  //    會被判成 rate-minute；Worker 改版（有 code）後才分得出來。
  //    什麼線索都沒有時也當 rate-minute、等 60 秒：最壞情況是多等一分鐘後再被擋一次
  return minute();
}

/**
 * 把一次 fetch 的結果分類。input：Response、Response 樣的物件（{ ok, status, headers:{ get }, text()/json() }）或 Error。
 * online 傳 navigator.onLine；false 就直接當離線，不看 input。
 * 回傳 { kind, status?, retryAfterSec?, code?, message? }，kind：
 * ok｜offline｜captive｜rate-minute｜rate-day｜server｜timeout｜client
 */
export async function classify(input, { online = true } = {}) {
  if (online === false) return { kind: "offline" };
  if (input == null) return { kind: "client", message: "沒有收到回應" };

  // Error（含 DOMException）：沒有數字的 status 就當成丟出來的錯誤
  if (typeof input.status !== "number") {
    if (input instanceof Error || typeof input.name === "string") return pack(classifyError(input));
    return { kind: "client", message: "回應格式不認得" };
  }

  const status = input.status;
  if (status >= 500) return { kind: "server", status };
  if (status === 429) return classify429(input);

  // 3xx：API 不會轉址，轉去別的地方多半是飯店 Wi-Fi 的登入頁（fetch 設 redirect:"manual" 時才看得到）
  if ((status >= 300 && status < 400) || input.type === "opaqueredirect") return { kind: "captive", status };

  if (status >= 200 && status < 300) {
    if (status === 204 || status === 205) return { kind: "ok", status }; // 本來就沒有 body，不可能是登入頁
    const type = String(header(input, "Content-Type") || "").toLowerCase();
    if (/^audio\//.test(type)) return { kind: "ok", status }; // 語音檔很大，不讀 body
    if (!/^application\/([\w.+-]+\+)?json\b/.test(type)) return { kind: "captive", status }; // HTML 登入頁、沒標頭
    const body = await readJson(input);
    if (!body.skipped && !body.ok) return { kind: "captive", status }; // 標 JSON 卻不是 JSON
    return { kind: "ok", status };
  }

  if (status >= 400) {
    const body = await readJson(input);
    const d = body.ok ? asObj(body.value) : {};
    return pack({ kind: "client", status, code: typeof d.code === "string" ? d.code : undefined, message: typeof d.error === "string" ? d.error : undefined });
  }
  return { kind: "client", status }; // 1xx 之類不會在這裡遇到
}

// 伺服器錯誤時等 2 秒再試一次，加 0～500 ms 隨機，避免一堆手機同時重試。attempt 目前不影響間隔（規格只重試一次）
export function retryDelayMs(attempt = 0, rand = Math.random) {
  const r = Number(rand());
  const jitter = Number.isFinite(r) ? Math.floor(Math.min(Math.max(r, 0), 0.999999) * 501) : 0;
  return 2000 + Math.min(jitter, 500);
}

const named = (message, name) => Object.assign(new Error(message), { name });

/**
 * 帶逾時的 fetch：timeoutMs 內沒拿到回應就丟 name 為 "TimeoutError" 的 Error，並 abort 底層請求。
 * 呼叫端自己給的 init.signal 也算數：它先 abort 就丟它的原因（通常是 AbortError），不會被當成逾時。
 * 逾時只管到「拿到回應標頭」為止，之後讀 body 卡住不在這裡處理。
 */
export async function fetchWithTimeout(url, init = {}, { timeoutMs = 12000, fetchFn = fetch } = {}) {
  const outer = init?.signal;
  const abortOf = (s) => s?.reason ?? named("The operation was aborted.", "AbortError");
  if (outer?.aborted) return Promise.reject(abortOf(outer));

  const ctl = new AbortController();
  return new Promise((resolve, reject) => {
    let timer = null;
    let onOuterAbort = null;
    const cleanup = () => {
      if (timer != null) clearTimeout(timer);
      if (onOuterAbort) outer.removeEventListener("abort", onOuterAbort);
      timer = null; onOuterAbort = null;
    };
    const fail = (err) => { cleanup(); reject(err); };

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        const err = named(`${timeoutMs} ms 內沒有回應`, "TimeoutError");
        fail(err);
        ctl.abort(err); // fetchFn 不理 signal 也沒關係，上面已經先 reject 了
      }, timeoutMs);
    }
    if (outer) {
      onOuterAbort = () => { fail(abortOf(outer)); ctl.abort(outer.reason); };
      outer.addEventListener("abort", onOuterAbort);
    }

    let p;
    try { p = Promise.resolve(fetchFn(url, { ...init, signal: ctl.signal })); } catch (e) { return fail(e); }
    p.then((res) => { cleanup(); resolve(res); }, fail); // 晚到的結果在 reject 之後 resolve／reject 都沒有作用
  });
}

/* ── 當天 AI 額度用完：記一筆，之後同一天不再打 API ───────────── */
// storage 壞掉（Safari 無痕、被禁用、setItem 超額）時退回這個記憶體表；放在模組層，
// 呼叫端每次重新 dayLimit() 也看得到之前標過的。
const memory = new Map();
export const dayLimitKey = (tripId) => `tgw-daylimit-${tripId}`;

/**
 * dayLimit(localStorage, tripId) → { isLimited(todayISO), mark(todayISO) }
 * todayISO 由呼叫端給。Worker 是用 UTC 日期重置的，建議傳 UTC 的 YYYY-MM-DD，才不會跟 Worker 差一段時間。
 */
export function dayLimit(storage, tripId) {
  const key = dayLimitKey(tripId);
  return {
    isLimited(todayISO) {
      let stored = null;
      try { stored = storage?.getItem?.(key) ?? null; } catch { /* 壞掉就只看記憶體 */ }
      return stored === todayISO || memory.get(key) === todayISO;
    },
    mark(todayISO) {
      memory.set(key, todayISO); // 一律記一份在記憶體，storage 寫不進去也不會漏
      try { storage?.setItem?.(key, todayISO); } catch { /* 寫不進去就算了 */ }
    },
  };
}

/**
 * tts.js 的 fetchSpeech 失敗時丟的 Error 帶 status／retryAfter／code／contentType（不是 Response）。
 * 轉成 classify 看得懂的 Response 樣物件：429 的 code 與文案放在 body、Retry-After 與 Content-Type 放在標頭；
 * 沒有數字 status 的（斷網的 TypeError、逾時）原樣回傳，classify 自己會分。
 */
export function responseLike(err) {
  if (!err || typeof err.status !== "number") return err;
  const h = {};
  if (Number.isFinite(err.retryAfter)) h["retry-after"] = String(err.retryAfter);
  if (err.contentType) h["content-type"] = String(err.contentType);
  else if (err.status >= 400) h["content-type"] = "application/json";
  const body = JSON.stringify({ ...(err.code ? { code: err.code } : {}), ...(err.message ? { error: err.message } : {}) });
  return {
    ok: err.status >= 200 && err.status < 300,
    status: err.status,
    headers: { get: (n) => h[String(n).toLowerCase()] ?? null },
    text: async () => body,
  };
}

/** 給橫幅用的文案；ok、client 或不認得的類別回空字串（不顯示橫幅） */
export function bannerText(cls) {
  switch (cls?.kind) {
    case "offline": return "目前沒有網路，用離線導遊（預錄語音、附近清單照常）";
    case "captive": return "這個 Wi-Fi 要先登入，請開瀏覽器登入後再試";
    case "rate-minute": {
      const n = Number(cls.retryAfterSec);
      return `問得有點快，${Number.isFinite(n) && n > 0 ? Math.ceil(n) : DEFAULT_WAIT_SEC} 秒後再問（現在先用離線導遊）`;
    }
    case "rate-day": return "今天 AI 額度用完，改用離線導遊";
    case "server":
    case "timeout": return "導遊連線不穩，先用離線導遊";
    default: return "";
  }
}

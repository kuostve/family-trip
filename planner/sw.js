// 旅遊 AI 導遊 service worker：頁面本身網路優先（改版立刻生效、斷網拿快取），導遊外掛用 cache-first，離線可看
// 行程 JSON（trips/*.json）也是網路優先，但只等 3 秒，逾時就拿快取並帶 x-tgw-from／x-tgw-cached-at 標頭，讓畫面標「離線資料」
// 同一個網站（kuostve.github.io）可能有好幾頁各自註冊 SW，快取共用一個空間：快取名帶上 SW 所在路徑，換版只清自己的舊快取
const SCOPE = new URL("./", self.location).pathname;
const VERSION = "v13-4e226f1d59"; // 1223 v2：行程 JSON 網路優先 3 秒逾時、音檔網址帶 ?v=、預抓進度與空間檢查；scripts/sync-pages.mjs 複製時會接上檔案指紋，內容一變就自動換版
const CACHE = `${SCOPE}|tag-${VERSION}`;
const AUDIO_CACHE = `${SCOPE}|tag-audio-v1`; // 音檔另外放，網站改版不用重抓；音檔換版靠網址的 ?v=（manifest 每支的 sha 前 8 碼），不用再改這個版號
// scripts/sync-pages.mjs 會把這份清單換成實際複製過去的檔案（GitHub Pages 子路徑沒有 manifest、icons、其他旅程）
const SHELL = [
  "./",
  "./index.html",
  "./widget/guide-widget.css",
  "./widget/guide-widget.js",
  "./js/api-base.js",
  "./js/center.js",
  "./js/geo.js",
  "./js/guide.js",
  "./js/local-answer.js",
  "./js/nearby.js",
  "./js/net.js",
  "./js/prompt.js",
  "./js/schema.js",
  "./js/speak.js",
  "./js/speech-input.js",
  "./js/trip.js",
  "./js/tts.js",
  "./trips/nanyang.json",
];

const TRIP_TIMEOUT_MS = 3000; // 行程 JSON 網路優先最多等這麼久，逾時改拿快取
const LOW_SPACE_BYTES = 50 * 1024 * 1024; // 預抓前剩餘空間（quota 減 usage）低於 50 MiB 就不抓

// 行程 JSON：只接這個 scope 底下的 trips/*.json（同網域另一站的行程不歸這支 SW 管）
const isTrip = (url) => url.origin === self.location.origin && url.pathname.startsWith(SCOPE) && /\/trips\/[^/]+\.json$/.test(url.pathname);

// 存進快取的副本把「存進去的時間」寫進標頭，斷網拿出來時畫面才知道資料多舊
async function stamped(res) {
  const h = new Headers(res.headers);
  h.set("x-tgw-cached-at", new Date().toISOString());
  return new Response(await res.clone().blob(), { status: res.status, statusText: res.statusText, headers: h });
}

// 從快取回的行程 JSON：加 x-tgw-from: cache；副本沒有存進去的時間（例如舊版 SW 存的）就退而用回應的 Date 標頭
function fromCache(res) {
  const h = new Headers(res.headers);
  h.set("x-tgw-from", "cache");
  if (!h.has("x-tgw-cached-at")) {
    const t = new Date(res.headers.get("Date") || NaN);
    if (!Number.isNaN(t.getTime())) h.set("x-tgw-cached-at", t.toISOString());
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

self.addEventListener("install", (e) => {
  // cache: "reload" 跳過瀏覽器 HTTP 快取（GitHub Pages 給 10 分鐘），存進來的一定是剛發布的版本
  e.waitUntil(
    caches.open(CACHE)
      .then(async (c) => {
        await c.addAll(SHELL.map((u) => new Request(u, { cache: "reload" })));
        // addAll 存的行程 JSON 沒有時間標頭：補蓋存進去的時間，第一次造訪後就斷網也讀得到「最後更新」
        await Promise.all(SHELL.map((u) => new URL(u, self.location)).filter(isTrip).map(async (u) => {
          const hit = await c.match(u.href);
          if (hit && !hit.headers.has("x-tgw-cached-at")) await c.put(u.href, await stamped(hit));
        }));
      })
      .then(() => self.skipWaiting())
  );
});

// 只清自己這一頁的舊版（和 v11 以前沒帶路徑的舊名），別頁的快取與音檔快取不動
const mine = (k) => k.startsWith(`${SCOPE}|tag-`) || /^tag-v\d+$/.test(k);
self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => mine(k) && k !== CACHE && k !== AUDIO_CACHE).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

/* ── 預錄導覽音檔：快取優先，新錄的檔不用改這裡 ──────────
   用網址（含 ?v=）當快取鍵存整檔：外掛的 HEAD 探測、<audio> 帶 Range 的 GET 都對到同一份。
   音檔網址的 ?v= 是 manifest 裡那支的 sha 前 8 碼（tts.js recordedUrl 與下面的 warm 用同一規則）：
   重錄同名檔 sha 就變，網址跟著變，舊快取不會被命中，自動重抓，不用改 AUDIO_CACHE 版號。
   iOS Safari 的 <audio> 一定要拿到 206 片段才肯播（給整檔 200 會播不出來），所以有 Range 就從快取切片回 206 */
const isAudio = (url) => url.origin === self.location.origin && /\/audio\/.+\.(m4a|mp3)$/i.test(url.pathname);

async function saveAudio(url) {
  const r = await fetch(url); // 不帶 Range 抓整檔，才能存進快取（206 不能存）
  if (r.status === 200 && /^audio\//.test(r.headers.get("Content-Type") || "audio/")) {
    await (await caches.open(AUDIO_CACHE)).put(url, r.clone());
  }
  return r;
}

async function slice(res, range) {
  const blob = await res.blob();
  const size = blob.size;
  const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
  let start = NaN, end = size - 1;
  if (m && m[1]) { start = +m[1]; if (m[2]) end = Math.min(+m[2], size - 1); }
  else if (m && m[2]) start = Math.max(size - +m[2], 0);
  if (!(start <= end)) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
  return new Response(blob.slice(start, end + 1), {
    status: 206,
    headers: {
      "Content-Type": res.headers.get("Content-Type") || "audio/mp4",
      "Content-Range": `bytes ${start}-${end}/${size}`,
      "Content-Length": String(end - start + 1),
      "Accept-Ranges": "bytes",
    },
  });
}

async function audio(req) {
  const url = req.url.split("#")[0]; // 只去掉 #，query（?v=）要留著：HEAD、GET、Range 都用同一個帶版本的鍵
  let full = await caches.match(url);
  if (!full) {
    try {
      if (req.method === "HEAD") return await fetch(req);
      full = await saveAudio(url);
      if (full.status !== 200) return full;
    } catch (err) {
      // 網路出錯（斷網）才退而求其次：同一支檔、任何版本的已存副本都比沒聲音好。
      // 離線時 manifest 讀不到，外掛組不出 ?v=，就靠這裡對到預抓存的帶版本副本。線上絕不走這條，不然換版永遠拿到舊的
      full = await (await caches.open(AUDIO_CACHE)).match(url, { ignoreSearch: true });
      if (!full) throw err;
    }
  }
  if (req.method === "HEAD") return new Response(null, { status: 200, headers: full.headers });
  const range = req.headers.get("Range");
  return range ? slice(full, range) : full;
}

// 預抓用的音檔網址：跟 tts.js 的 recordedUrl 同一規則（<id>.m4a，有 sha 就加 ?v=<sha 前 8 碼>）
function audioKey(manifestUrl, id, sha) {
  const u = new URL(`${encodeURIComponent(id)}.m4a`, manifestUrl);
  if (sha) u.searchParams.set("v", String(sha).slice(0, 8));
  return u.href;
}

// 訊息只送給這個 scope 底下的頁面：includeUncontrolled 會連同網域另一站的視窗一起列出來，要自己濾掉
async function tell(msg) {
  try {
    const list = (await self.clients?.matchAll?.({ includeUncontrolled: true, type: "window" })) || [];
    for (const c of list) {
      try {
        const u = new URL(c.url);
        if (u.origin === self.location.origin && u.pathname.startsWith(SCOPE)) c.postMessage(msg);
      } catch { /* 單一頁面送不到不影響其他 */ }
    }
  } catch { /* 沒有 clients 就不通知 */ }
}

// 剩餘空間（quota 減 usage）< 50 MiB 才算不足。沒有 estimate（舊 iOS）、estimate 丟錯或數字不全都當作沒得檢查，照抓
async function lowSpace() {
  try {
    const nav = self.navigator ?? (typeof navigator === "undefined" ? undefined : navigator);
    const est = await nav?.storage?.estimate?.();
    if (est && Number.isFinite(est.quota) && Number.isFinite(est.usage)) return est.quota - est.usage < LOW_SPACE_BYTES;
  } catch { /* 查不到就不擋 */ }
  return false;
}

// 第一次抓齊後請瀏覽器別在空間吃緊時清掉這份離線包；已經是 persisted 就不再問，被拒絕也沒關係
async function keepStorage() {
  try {
    const nav = self.navigator ?? (typeof navigator === "undefined" ? undefined : navigator);
    const s = nav?.storage;
    if (!s?.persist) return;
    if (s.persisted && (await s.persisted())) return;
    await s.persist();
  } catch { /* 拿不到持久化也不影響播放 */ }
}

// 只清這個旅程音檔資料夾（直接底下的檔）裡、不在 manifest 預期網址清單的項目：舊版 ?v=、下架的 id、v12 時代不帶 ?v= 的舊鍵
async function prune(c, manifestUrl, keep) {
  const dir = new URL("./", manifestUrl).href;
  for (const req of await c.keys()) {
    if (req.url.startsWith(dir) && !req.url.slice(dir.length).split("?")[0].includes("/") && !keep.has(req.url)) await c.delete(req);
  }
}

// 外掛通知 { type: "warm-audio", manifest: ".../audio/<旅程>/manifest.json" }：照 build-audio 的 manifest 背景預抓還沒存的音檔，
// 沒聽過的景點離線也能秒播。一支一支抓、失敗就跳過，下次再補；只收同網站的網址
async function warm(manifestUrl) {
  const r = await fetch(manifestUrl);
  if (!r.ok) return;
  const items = (await r.json())?.items;
  if (!items || typeof items !== "object") return;
  const ids = Object.keys(items);
  const total = ids.length;
  if (!total) return; // 空的 manifest 不當成「全部下架」，免得清光快取
  const keys = ids.map((id) => audioKey(manifestUrl, id, items[id]?.sha));
  const c = await caches.open(AUDIO_CACHE);
  let done = 0;
  const missing = [];
  for (const k of keys) (await c.match(k)) ? done++ : missing.push(k);
  if (missing.length && (await lowSpace())) return tell({ type: "warm-stop", reason: "low-space" });
  if (!missing.length) await tell({ type: "warm-progress", done, total }); // 早就抓齊：告訴畫面 N/N
  let fetched = 0;
  for (const k of missing) {
    try {
      await saveAudio(k);
      if (await c.match(k)) { done++; fetched++; await tell({ type: "warm-progress", done, total }); }
    } catch { /* 這支沒抓到（斷網、逾時）就跳過，下次只補還沒存的 */ }
  }
  // 沒抓齊就不清舊版：舊版還是這支檔離線唯一的副本；抓齊了才清，也才請瀏覽器持久保存
  if (done < total) return;
  await prune(c, manifestUrl, new Set(keys));
  if (fetched) await keepStorage();
}

// 頁面連開或重複通知時，同一份 manifest 同時只跑一趟，不重複抓
const warming = new Map();
function warmOnce(manifestUrl) {
  if (!warming.has(manifestUrl)) warming.set(manifestUrl, warm(manifestUrl).catch(() => {}).finally(() => warming.delete(manifestUrl)));
  return warming.get(manifestUrl);
}

self.addEventListener("message", (e) => {
  const d = e.data || {};
  if (d.type !== "warm-audio" || !d.manifest) return;
  const origin = self.location.origin;
  let url;
  try { url = new URL(d.manifest, self.location); } catch { return; }
  if ((e.origin && e.origin !== origin) || url.origin !== origin || !/\/audio\/[^/]+\/manifest\.json$/.test(url.pathname)) return;
  e.waitUntil(warmOnce(url.href));
});

// 打開頁面走網路優先：家人常看的站改版要立刻看到新版；斷網（或網路出錯）才拿快取
async function page(req) {
  try {
    const r = await fetch(req);
    if (r.ok) {
      const copy = r.clone();
      caches.open(CACHE).then((c) => c.put(req, copy));
    }
    return r;
  } catch {
    return (await caches.match(req, { ignoreSearch: true })) || Response.error();
  }
}

// 飯店 Wi-Fi 登入頁（captive portal）常攔截請求回 200 text/html 或重導向：只有未重導向且為 JSON 的 2xx 回應才算有效行程資料
const isJsonTrip = (r) => Boolean(r?.ok && !r.redirected && /application\/json|\+json/i.test(r.headers?.get("Content-Type") || ""));

// 行程 JSON 網路優先、最多等 3 秒：網路來的原封回（不加標頭）並把帶時間的副本存起來；
// 逾時、斷網、非 JSON／重導向或伺服器出錯就拿快取，回應加 x-tgw-from: cache 與 x-tgw-cached-at。逾時後網路晚到的新資料照樣更新快取
function trip(e) {
  const req = e.request;
  const opened = caches.open(CACHE); // 同步開頭就啟動，waitUntil 也要在事件還活著時登記
  const net = fetch(req).then(async (r) => {
    if (isJsonTrip(r)) {
      try { await (await opened).put(req, await stamped(r)); } catch { /* 存不進去（空間滿）也要把網路資料回給頁面 */ }
    }
    return r;
  });
  e.waitUntil?.(net.catch(() => {}));
  return (async () => {
    let timer, r;
    try {
      r = await Promise.race([net, new Promise((res) => { timer = setTimeout(res, TRIP_TIMEOUT_MS, null); })]);
    } catch { /* 斷網：r 留空，往下拿快取 */ } finally { clearTimeout(timer); }
    if (isJsonTrip(r)) return r;
    const c = await opened;
    const hit = (await c.match(req)) || (await caches.match(req));
    if (hit) return fromCache(hit);
    if (r) return r; // 伺服器回錯誤又沒快取可退：照實回
    return net.catch(() => Response.error()); // 逾時又沒快取：繼續等網路，不要先回錯
  })();
}

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (url.pathname.startsWith("/api/")) return;
  if (isAudio(url) && (e.request.method === "GET" || e.request.method === "HEAD")) return e.respondWith(audio(e.request));
  // 其他非 GET 與 audio/ 底下的非音檔（manifest.json）交給瀏覽器自己抓
  if (e.request.method !== "GET" || url.pathname.includes("/audio/")) return;
  if (e.request.mode === "navigate") return e.respondWith(page(e.request));
  if (isTrip(url)) return e.respondWith(trip(e));
  e.respondWith(
    caches.match(e.request).then((hit) => {
      const net = fetch(e.request).then((r) => {
        if (r.ok) {
          const copy = r.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy));
        }
        return r;
      }).catch(() => hit);
      return hit || net;
    })
  );
});

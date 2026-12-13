// 旅遊 AI 導遊 service worker：頁面本身網路優先（改版立刻生效、斷網拿快取），導遊外掛與旅程 JSON 用 cache-first，離線可看
// 同一個網站（kuostve.github.io）可能有好幾頁各自註冊 SW，快取共用一個空間：快取名帶上 SW 所在路徑，換版只清自己的舊快取
const SCOPE = new URL("./", self.location).pathname;
const VERSION = "v12-cc3498e9d7"; // 1213 GitHub Pages 子路徑版：頁面改網路優先、音檔分開放；scripts/sync-pages.mjs 複製時會接上檔案指紋，內容一變就自動換版
const CACHE = `${SCOPE}|tag-${VERSION}`;
const AUDIO_CACHE = `${SCOPE}|tag-audio-v1`; // 音檔另外放，網站改版不用重抓；重錄同名檔（build-audio --redo-stale）才換這個版號
// scripts/sync-pages.mjs 會把這份清單換成實際複製過去的檔案（GitHub Pages 子路徑沒有 manifest、icons、其他旅程）
const SHELL = [
  "./",
  "./index.html",
  "./widget/guide-widget.css",
  "./widget/guide-widget.js",
  "./js/api-base.js",
  "./js/geo.js",
  "./js/guide.js",
  "./js/prompt.js",
  "./js/schema.js",
  "./js/speech-input.js",
  "./js/trip.js",
  "./js/tts.js",
  "./trips/nanyang.json",
];

self.addEventListener("install", (e) => {
  // cache: "reload" 跳過瀏覽器 HTTP 快取（GitHub Pages 給 10 分鐘），存進來的一定是剛發布的版本
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: "reload" })))).then(() => self.skipWaiting()));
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
   用網址當快取鍵存整檔：外掛的 HEAD 探測、<audio> 帶 Range 的 GET 都對到同一份。
   iOS Safari 的 <audio> 一定要拿到 206 片段才肯播（給整檔 200 會播不出來），所以有 Range 就從快取切片回 206。
   重錄同名檔（build-audio --redo-stale）後要把 AUDIO_CACHE 換版，舊音檔才會重抓 */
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
  const url = req.url.split("#")[0];
  let full = await caches.match(url);
  if (!full) {
    if (req.method === "HEAD") return fetch(req);
    full = await saveAudio(url);
    if (full.status !== 200) return full;
  }
  if (req.method === "HEAD") return new Response(null, { status: 200, headers: full.headers });
  const range = req.headers.get("Range");
  return range ? slice(full, range) : full;
}

// 外掛通知 { type: "warm-audio", manifest: ".../audio/<旅程>/manifest.json" }：照 build-audio 的 manifest 背景預抓還沒存的音檔，
// 沒聽過的景點離線也能秒播。一支一支抓、失敗就跳過；只收同網站的網址
async function warm(manifestUrl) {
  const r = await fetch(manifestUrl);
  if (!r.ok) return;
  const { items = {} } = await r.json();
  const c = await caches.open(AUDIO_CACHE);
  for (const id of Object.keys(items)) {
    const url = new URL(`${encodeURIComponent(id)}.m4a`, manifestUrl).href;
    if (!(await c.match(url))) await saveAudio(url).catch(() => {});
  }
}

self.addEventListener("message", (e) => {
  const d = e.data || {};
  if (d.type !== "warm-audio" || !d.manifest) return;
  const origin = self.location.origin;
  let url;
  try { url = new URL(d.manifest, self.location); } catch { return; }
  if ((e.origin && e.origin !== origin) || url.origin !== origin || !/\/audio\/[^/]+\/manifest\.json$/.test(url.pathname)) return;
  e.waitUntil(warm(url.href).catch(() => {}));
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

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (url.pathname.startsWith("/api/")) return;
  if (isAudio(url) && (e.request.method === "GET" || e.request.method === "HEAD")) return e.respondWith(audio(e.request));
  // 其他非 GET 與 audio/ 底下的非音檔（manifest.json）交給瀏覽器自己抓
  if (e.request.method !== "GET" || url.pathname.includes("/audio/")) return;
  if (e.request.mode === "navigate") return e.respondWith(page(e.request));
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

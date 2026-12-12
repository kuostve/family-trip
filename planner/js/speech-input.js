// 語音輸入：包一層 SpeechRecognition，一次辨識只送出一次。
// 手機瀏覽器常見重複事件：isFinal 結果連來兩次、onend 觸發兩次、error 後又 end，都只算一次。
export function listenOnce(SR, { lang = "zh-TW", onText, onSubmit, onError, onEnd } = {}) {
  const r = new SR();
  r.lang = lang;
  r.interimResults = true;
  r.continuous = false;
  let submitted = false, ended = false, text = "";
  const submit = () => {
    if (submitted) return;
    submitted = true;
    const q = text.trim();
    if (q) onSubmit?.(q);
  };
  r.onresult = (e) => {
    if (submitted) return;
    const res = Array.from(e.results || []);
    text = res.map((x) => x[0]?.transcript || "").join("");
    onText?.(text);
    if (res.length && res[res.length - 1].isFinal) {
      submit();
      try { r.stop(); } catch { /* 已經停了 */ }
    }
  };
  r.onerror = (e) => {
    if (submitted) return;
    submitted = true; // 出錯就不送半句話
    if (e.error !== "aborted") onError?.(e.error);
  };
  r.onend = () => {
    if (ended) return;
    ended = true;
    submit();
    onEnd?.();
  };
  r.start();
  return r;
}

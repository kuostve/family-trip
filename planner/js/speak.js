// 沒網路又沒預錄音檔時的最後一招：用瀏覽器內建的 speechSynthesis 念離線導遊的文字。
// 只念中文聲音（zh-TW 優先，其次 zh）；沒有就不念，畫面照樣顯示文字。聲音比較機械，所以只在 TTS 用不了時才退到這裡。
// synth、utterance 都可注入，測試用假的就好。

const norm = (lang) => String(lang ?? "").toLowerCase().replace(/_/g, "-");
const isTw = (v) => /^zh-(hant-)?tw(-|$)/.test(norm(v?.lang));
const isZh = (v) => /^zh(-|$)/.test(norm(v?.lang));

/**
 * 從 getVoices() 的結果挑中文聲音：lang 開頭 zh-TW（含 zh_TW）優先，其次 zh；都沒有回 null。
 * 同一組裡 localService 的排前面（離線才念得出來），其餘維持原順序。
 */
export function pickZhVoice(voices) {
  const list = Array.from(voices ?? []).filter((v) => v && typeof v === "object");
  for (const match of [isTw, isZh]) {
    const hit = list.filter(match);
    if (hit.length) return hit.find((v) => v.localService === true) ?? hit[0];
  }
  return null;
}

// 每個 synth 目前在念的那一句。換句或停止後，被取消的舊句子晚到的 end／error 事件不能再叫到 onEnd
const active = new WeakMap();

/**
 * 念一段文字。回傳 { ok:true }，或 { ok:false, reason }：
 * no-synth（瀏覽器沒有 speechSynthesis）｜empty（沒有文字）｜no-zh-voice（沒有中文聲音）｜error（建立或播放時丟錯）
 * 注意：Chrome 剛開頁時 getVoices() 可能還是空的（要等 voiceschanged），那時會回 no-zh-voice；
 * iOS 要在點擊事件裡呼叫才念得出來。
 */
export function speakLocal(text, { synth = globalThis.speechSynthesis, makeUtterance = (t) => new SpeechSynthesisUtterance(t), onEnd } = {}) {
  if (!synth || typeof synth.speak !== "function") return { ok: false, reason: "no-synth" };
  const t = String(text ?? "").trim();
  if (!t) return { ok: false, reason: "empty" };

  let voice;
  try { voice = pickZhVoice(synth.getVoices?.()); } catch { return { ok: false, reason: "error" }; }
  if (!voice) return { ok: false, reason: "no-zh-voice" };

  try {
    active.delete(synth); // 先忘掉舊的，被換掉的句子不會再叫到它的 onEnd
    synth.cancel?.();
    const u = makeUtterance(t);
    u.voice = voice;
    u.lang = voice.lang;
    const finish = () => {
      if (active.get(synth) !== u) return;
      active.delete(synth);
      onEnd?.();
    };
    u.onend = finish;
    u.onerror = finish;
    active.set(synth, u); // 同時避免 Chrome 在念完前把 utterance 回收掉而收不到 end
    try { synth.speak(u); } catch (e) { active.delete(synth); throw e; }
    return { ok: true };
  } catch {
    return { ok: false, reason: "error" };
  }
}

/** 停掉正在念的。沒有 speechSynthesis 或 cancel 丟錯都不報錯；主動停止或被新的一句換掉，都不會叫 onEnd */
export function stopLocal(synth = globalThis.speechSynthesis) {
  if (!synth) return;
  active.delete(synth);
  try { synth.cancel?.(); } catch { /* 停不掉就算了 */ }
}

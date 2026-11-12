// captions.js — コントロール窓の字幕タップ。
// 音声グラフ(audio.js の meters)から各窓の音を ScriptProcessor で受け、
// 6 秒チャンク(16kHz mono・最大 12 秒)にして main へ送る。
// v1 app.js(:315-443)の移植。推論の直列化と最新チャンク優先は main 側で行う。
"use strict";

const cap = { taps: new Map(), active: false };
window.captionBus = cap;

function detachTap(slotId) {
  const st = cap.taps.get(slotId);
  if (!st) return;
  if (st.proc) {
    st.proc.onaudioprocess = null;
    try { st.proc.disconnect(); } catch { }
    try { st.sink?.disconnect(); } catch { }
  }
  cap.taps.delete(slotId);
}

function attachTap(slotId) {
  detachTap(slotId);
  const bus = window.audioBus;
  const m = bus?.meters.get(slotId);
  const ctx = bus?.audioCtx;
  if (!m || !ctx) return false; // capture 未確立。次の ensureMeters 後の sync で付く
  const st = { proc: null, sink: null, accum: [], accumLen: 0, busy: false };
  st.proc = ctx.createScriptProcessor(4096, 2, 1);
  st.sink = ctx.createGain();
  st.sink.gain.value = 0; // onaudioprocess を回すためのダミー出力(無音)
  m.src.connect(st.proc);
  st.proc.connect(st.sink);
  st.sink.connect(ctx.destination);
  const dec = Math.max(1, Math.round(ctx.sampleRate / 16000));
  st.proc.onaudioprocess = (e) => {
    if (!cap.active) return;
    const s = cap.taps.get(slotId);
    if (!s) return;
    const L = e.inputBuffer.getChannelData(0);
    const R = e.inputBuffer.numberOfChannels > 1 ? e.inputBuffer.getChannelData(1) : L;
    for (let i = 0; i < L.length; i += dec) {
      let sum = 0, n = 0;
      for (let j = 0; j < dec && i + j < L.length; j++) {
        sum += ((L[i + j] ?? 0) + (R[i + j] ?? 0)) / 2;
        n++;
      }
      s.accum.push(n ? sum / n : 0);
      s.accumLen++;
    }
    if (s.accumLen >= 16000 * 6 && !s.busy) sendChunk(slotId);
  };
  cap.taps.set(slotId, st);
  return true;
}

function sendChunk(slotId) {
  const st = cap.taps.get(slotId);
  if (!st) return;
  // 長く溜まりすぎた場合は直近 12 秒だけ送る(v1 と同じ)
  const total = Math.min(st.accumLen, 16000 * 12);
  const floats = st.accum.slice(st.accumLen - total);
  const pcm = new Int16Array(floats.length);
  for (let i = 0; i < floats.length; i++) {
    const v = Math.max(-1, Math.min(1, floats[i] ?? 0));
    pcm[i] = v < 0 ? v * 32768 : v * 32767;
  }
  st.accum = [];
  st.accumLen = 0;
  st.busy = true;
  window.mv
    .captionChunk(slotId, pcm.buffer)
    .catch(() => { })
    .finally(() => {
      st.busy = false;
      if (cap.active && st.accumLen >= 16000 * 6) sendChunk(slotId);
    });
}

// 全ての capture 対象(実スロット+検証用プローブ)にタップを張る。
// 消えた窓の分は片付ける
function sync() {
  if (!cap.active) return;
  const bus = window.audioBus;
  if (!bus) return;
  for (const id of bus.meters.keys()) {
    if (!cap.taps.has(id)) attachTap(id);
  }
  for (const id of [...cap.taps.keys()]) {
    if (!bus.meters.has(id)) detachTap(id);
  }
}

function setActive(on) {
  cap.active = !!on;
  window.mv.captionActive(on);
  if (!on) {
    for (const id of [...cap.taps.keys()]) detachTap(id);
  } else {
    sync();
  }
}

window.captionBus.setActive = setActive;
window.captionBus.sync = sync;

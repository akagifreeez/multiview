// audio.js — コントロール窓の音声グラフ。
// 全 player 窓は Electron 層で muted に保たれ、ここが各窓の音を tab-capture して
// analyser(分析用)+ GainNode(出力)へ回す。聞く窓(🔊)だけ destination に繋がる。
// v1 app.js の ensureMeters(:449-484)/syncOutputs(:230-257)/eqChainFor(:202-228)を
// 窓ベースに移植。Phase 0 スパイクで「窓をまたぐ capture」は実走済み(-9dB 観測)。
"use strict";

const bus = {
  audioCtx: null,
  meters: new Map(), // slotId → { stream, src, analyser, outAnalyser, gain, hpf, presence, lpf, connected }
  voiceBoost: false,
};
window.audioBus = bus;

async function captureIds() {
  return window.mv.captureIds();
}

async function ensureMeters() {
  // captureIds の返す対象(実スロット+検証用プローブ)をすべて capture する。
  // スロットでないIDも字幕タップの対象になるため、slots 引数は不要
  const ids = await captureIds();
  const idSet = new Set(ids.map((i) => i.id));
  for (const { id, sourceId } of ids) {
    if (bus.meters.has(id)) continue;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: sourceId } },
      });
      bus.audioCtx ??= new AudioContext();
      // AudioContext はユーザー操作なしで作ると suspended のままになる(起動直後の
      // 無音の原因)。resume を掛けてから使う
      if (bus.audioCtx.state === "suspended") bus.audioCtx.resume().catch(() => {});
      const src = bus.audioCtx.createMediaStreamSource(stream);
      const analyser = bus.audioCtx.createAnalyser();
      analyser.fftSize = 1024;
      analyser.smoothingTimeConstant = 0.5;
      src.connect(analyser); // destination には繋がない(出力は syncOutputs が行う)
      // 出力側の検証用タップ(GainNode の後ろ。出力音の dB を計測できる)
      const outAnalyser = bus.audioCtx.createAnalyser();
      outAnalyser.fftSize = 1024;
      bus.meters.set(id, {
        stream, src, analyser, outAnalyser,
        gain: null, hpf: null, presence: null, lpf: null,
        connected: false,
        buf: new Float32Array(analyser.frequencyBinCount),
        obuf: new Float32Array(outAnalyser.frequencyBinCount),
      });
    } catch (e) {
      console.error("multiview: meter capture failed:", e?.message ?? e);
    }
  }
  // 消えた窓のメーターを止める(ノードも切り離して GC できるようにする)
  for (const [id, m] of [...bus.meters]) {
    if (!idSet.has(id)) {
      bus.meters.delete(id);
      m.stream.getTracks().forEach((t) => t.stop());
      for (const n of [m.src, m.hpf, m.presence, m.lpf, m.gain]) {
        try { n?.disconnect(); } catch { }
      }
    }
  }
}

function eqChainFor(m) {
  // 3段の EQ: 200Hz 以下をカット(ゲーム音のドンを落とす)→ 2.5kHz を持ち上げ
  // (声の芯)→ 8kHz 以上をカット(高域ノイズを落とす)。v1 と同じ値
  m.hpf ??= (() => {
    const f = bus.audioCtx.createBiquadFilter();
    f.type = "highpass";
    f.frequency.value = 200;
    f.Q.value = 0.7;
    return f;
  })();
  m.presence ??= (() => {
    const f = bus.audioCtx.createBiquadFilter();
    f.type = "peaking";
    f.frequency.value = 2500;
    f.Q.value = 0.9;
    f.gain.value = 6;
    return f;
  })();
  m.lpf ??= (() => {
    const f = bus.audioCtx.createBiquadFilter();
    f.type = "lowpass";
    f.frequency.value = 8000;
    f.Q.value = 0.7;
    return f;
  })();
  return [m.hpf, m.presence, m.lpf];
}

function syncOutputs(slots, voiceBoost) {
  bus.voiceBoost = !!voiceBoost;
  // 出力の前に AudioContext を起こす(起動直後やバックグラウンド復帰後の無音対策)
  if (bus.audioCtx?.state === "suspended") bus.audioCtx.resume().catch(() => {});
  for (const s of slots) {
    if (!s.kind) continue;
    const m = bus.meters.get(s.id);
    if (!m) continue;
    m.gain ??= bus.audioCtx.createGain();
    const should = !!s.listen;
    if (should && m.connected !== true) {
      m.gain.gain.value = s.volume / 100;
      m.src.disconnect();
      if (bus.voiceBoost) {
        const [a, b, c] = eqChainFor(m);
        m.src.connect(a); a.connect(b); b.connect(c); c.connect(m.gain);
      } else {
        m.src.connect(m.gain);
      }
      m.gain.connect(bus.audioCtx.destination);
      m.gain.connect(m.outAnalyser); // 検証用タップ(出力に影響しない並列接続)
      m.connected = true;
    } else if (!should && m.connected === true) {
      try { m.gain.disconnect(); } catch { }
      m.connected = false;
    } else if (should) {
      m.gain.gain.value = s.volume / 100; // 音量スライダーを反映し続ける
    }
  }
}

// 声強調の ON/OFF。聞いている窓の配線を作り直して即反映する
// (syncOutputs は「未接続→接続」の瞬間しか EQ を組まないため、ここで一度全て外す)
function setVoiceBoost(on) {
  for (const [, m] of bus.meters) {
    for (const n of [m.src, m.hpf, m.presence, m.lpf, m.gain]) {
      try { n?.disconnect(); } catch { }
    }
    m.connected = false;
  }
}

// 現在のレベル(検証/デバッグ用)。captureDb=各窓の音源、outDb=出力に流れている音
function debugLevels() {
  const read = (an, buf) => {
    an.getFloatTimeDomainData(buf);
    let sum = 0;
    for (const v of buf) sum += v * v;
    return Math.round(20 * Math.log10(Math.sqrt(sum / buf.length) || 1e-9) * 10) / 10;
  };
  return [...bus.meters.entries()].map(([id, m]) => ({
    id: id.slice(0, 8),
    captureDb: read(m.analyser, m.buf),
    outDb: m.connected ? read(m.outAnalyser, m.obuf) : null,
    connected: m.connected,
    ctxState: bus.audioCtx?.state ?? "none",
  }));
}

bus.ensureMeters = ensureMeters;
bus.syncOutputs = syncOutputs;
bus.setVoiceBoost = setVoiceBoost;
bus.debugLevels = debugLevels;

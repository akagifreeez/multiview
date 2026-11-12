// app.js — スロット管理・音声ミキサー・自動音声切替
// デスクトップ版: プレイヤーを WebContentsView(窓ごとの独立 webContents)として配置し、
//   メインページは UI のみを描画する。音声の聞く/聞かないと音量は main 側で制御し、
//   窓単位の音声分析(自動音声切替)が可能。
// Web 版: 従来どおり iframe + postMessage(プレイヤー側 mute で exclusive listen)。
//
// 状態は localStorage(プロファイル別)に保存し、再読み込みで復元する。
// 監視(watch.js)からのライブ自動オープンは multiview:open-live イベントで受ける。

"use strict";

// ── プロファイル ─────────────────────────────
// ?p=name で名前空間を分ける。別ウィンドウで異なる ?p= を開けば独立した窓構成になる。

const PROFILE = (new URLSearchParams(location.search).get("p") ?? "default")
  .replace(/[^\w-]/g, "").slice(0, 20) || "default";

const LS_SLOTS = `multiview.${PROFILE}.slots.v2`;
const LS_COLS = `multiview.${PROFILE}.cols.v2`;
const LS_FREE = `multiview.${PROFILE}.freelayout`;
const LS_CAPTIONS = `multiview.${PROFILE}.captions`;
const desktop = typeof window.multiview !== "undefined";

const grid = document.getElementById("grid");
const template = document.getElementById("slot-template");
const emptyHint = document.getElementById("empty-hint");
const profileBadge = document.getElementById("profile-badge");

// トースト(共通)。watch.js からも使う
function toast(message) {
  const area = document.getElementById("toast-area");
  const el = document.createElement("div");
  el.className = "toast";
  el.textContent = message;
  area.append(el);
  setTimeout(() => el.classList.add("show"));
  setTimeout(() => {
    el.classList.remove("show");
    setTimeout(() => el.remove(), 300);
  }, 6000);
}
window.mvToast = toast;

// ── 状態 ─────────────────────────────────────

let slots = loadSlots();

function loadSlots() {
  const migrate = PROFILE === "default" && localStorage.getItem("multiview.slots.v1");
  if (migrate) {
    // v1(プロファイル無し)から引き継いで旧キーは掃除する
    localStorage.setItem(LS_SLOTS, migrate);
    localStorage.removeItem("multiview.slots.v1");
    localStorage.removeItem("multiview.cols.v1");
  }
  try {
    const raw = JSON.parse(localStorage.getItem(LS_SLOTS) ?? "[]");
    if (!Array.isArray(raw)) return [];
    // 起動時は必ず無音で開始(前回の ON がそのまま復元されると、準備が整うまで
    // 「ボタンは ON なのに無音」の幽霊状態になるため)。🔊を押せば確実に鳴る
    return raw.filter(isValidSlot).map(normalizeSlot)
      .map(s => { s.audio.listen = false; return s; });
  } catch {
    return [];
  }
}

function isValidSlot(s) {
  return s && typeof s.id === "string"
    && ((s.kind === "youtube" && typeof s.videoId === "string" && /^[\w-]{11}$/.test(s.videoId))
      || (s.kind === "twitch" && ((typeof s.channel === "string" && /^[A-Za-z0-9_]{3,25}$/.test(s.channel))
        || (typeof s.video === "string" && /^\d{5,15}$/.test(s.video)))));
}

function normalizeSlot(s) {
  const vol = s.audio?.volume;
  const r = s.rect;
  return {
    id: s.id,
    kind: s.kind,
    videoId: s.videoId,
    channel: s.channel,
    video: s.video,
    syncStartTs: Number.isFinite(s.syncStartTs) ? s.syncStartTs : undefined,
    // 配信待機枠(開始時に自動再生へ切り替える)
    wait: s.wait === true ? true : undefined,
    // 自由配置の矩形(グリッドモードでは参照しない)。w/h は正の値のみ
    // (手で localStorage を編ると負値が入り得るが、保存して復元すると配置が壊れる)
    rect: (r && Number.isFinite(r.x) && Number.isFinite(r.y) && Number.isFinite(r.w) && Number.isFinite(r.h)
      && r.w > 0 && r.h > 0)
      ? { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.w), h: Math.round(r.h) }
      : undefined,
    audio: {
      volume: Number.isFinite(vol) ? Math.min(100, Math.max(0, Math.round(vol))) : 100,
      listen: s.audio?.listen === true,
    },
  };
}

function saveSlots() {
  // 一時フラグ(_edit 等)は保存しない
  localStorage.setItem(LS_SLOTS, JSON.stringify(slots.map(normalizeSlot)));
}

function slotLabel(slot) {
  if (slot.kind === "youtube") return `YouTube · ${slot.videoId.slice(0, 8)}`;
  return slot.video ? `Twitch VOD · ${slot.video}` : `Twitch · ${slot.channel}`;
}

// ── URL パース ───────────────────────────────

const YT_ID_RE = /^[\w-]{11}$/;
const YT_URL_RES = [
  /youtu\.be\/([\w-]{11})/,
  // v= は先頭パラメータか & の直後に限る(旧の [^#]*v= は nov= のような
  // 部分的なパラメータ名を v= と誤認して後続の値を動画IDとして掴んだ)
  /youtube\.com\/(?:watch\?(?:[^#]*&)?v=|live\/|shorts\/|embed\/)([\w-]{11})/,
];
const TW_URL_RE = /twitch\.tv\/([A-Za-z0-9_]{3,25})/;

// 返り値: {kind:"youtube", videoId} | {kind:"twitch", channel または video} | null
function parseSource(text) {
  const s = String(text ?? "").trim();
  if (!s) return null;
  for (const re of YT_URL_RES) {
    const m = s.match(re);
    if (m) return { kind: "youtube", videoId: m[1] };
  }
  // Twitch VOD(twitch.tv/videos/12345678)。先に channel より優先
  const vod = s.match(/twitch\.tv\/videos\/(\d{5,15})/);
  if (vod) return { kind: "twitch", video: vod[1], channel: null };
  // /videos/<ID桁数外> は VOD 判定から落ちるため、素通しだとチャンネル名
  // "videos" として開けてしまう。存在しない窓になるので非対応(null)で弾く
  if (/twitch\.tv\/videos\//.test(s)) return null;
  const tw = s.match(TW_URL_RE);
  if (tw) return { kind: "twitch", channel: tw[1].toLowerCase() };
  if (YT_ID_RE.test(s)) return { kind: "youtube", videoId: s };
  if (/^[A-Za-z0-9_]{3,25}$/.test(s)) return { kind: "twitch", channel: s.toLowerCase() };
  return null;
}

function buildEmbedUrl(slot) {
  if (slot.kind === "youtube") {
    // mute=1 で開かないとブラウザの autoplay ポリシーに阻まれる。
    // enablejsapi+origin は postMessage 音量制御の前提
    return `https://www.youtube-nocookie.com/embed/${slot.videoId}?autoplay=1&mute=1&rel=0&enablejsapi=1&origin=${location.origin}`;
  }
  // VOD は video= を、チャンネルは channel= を使う。parent は必須
  const target = slot.video ? `video=${slot.video}` : `channel=${slot.channel}`;
  return `https://player.twitch.tv/?${target}&parent=${location.hostname}&autoplay=true&muted=true`;
}

// ── 音声ミキサー ─────────────────────────────
// exclusive listen: 「聞く」を押した窓だけ音を出し、他の窓は自動でミュートする。

function playerCommand(slot, func, args) {
  // Web 版: iframe 内プレイヤーへ postMessage。デスクトップ版は player.html が中継を受ける
  if (desktop) {
    window.multiview.playerCommand(slot.id, func, args);
  } else {
    // WebContentsView 化で iframeOf() は削除されたため、スロット DOM から iframe を引く
    const iframe = grid.querySelector(`.slot[data-id="${slot.id}"] .slot-iframe`);
    if (!iframe?.contentWindow) return;
    try {
      iframe.contentWindow.postMessage(JSON.stringify({ event: "command", func, args }), "*");
    } catch { /* iframe 未読込 */ }
  }
}

function applyAudio(slot, attempt = 0) {
  if (!slot.kind || !slot.audio) return;
  if (desktop) {
    // 出力は capture 経由(syncOutputs): ビューは main 側で常に無音。
    // ビューのミュート解除+unMute+playVideo 方式は再生が開始しない環境があった
    // (ユーザー実測: capture 経由は音が出るため、確実なこちらに統一)
    syncOutputs();
  } else if (slot.kind === "youtube") {
    playerCommand(slot, slot.audio.listen ? "unMute" : "mute", []);
    playerCommand(slot, "setVolume", [slot.audio.volume]);
  } else {
    playerCommand(slot, "setVolume", [slot.audio.listen ? slot.audio.volume / 100 : 0]);
    if (slot.audio.listen) {
      // unmute は名前ゆれがあるため両方試す(効かない音量0側が主軸なので無害)
      playerCommand(slot, "unMute", []);
      playerCommand(slot, "unmute", []);
    }
  }
  // iframe 読込直後はコマンドが握り潰されるため、最大 2 回だけ再送する。
  // (attempt を引数で渡さないと再送が自分自身を再登録して指数的に増える)
  if (attempt < 2) {
    setTimeout(() => { if (slot.kind && slot.audio?.listen) applyAudio(slot, attempt + 1); }, attempt === 0 ? 2000 : 5000);
  }
}

// 聞く窓の capture 音を GainNode 経由でスピーカーに接続/切断する。
// 「声強調」ON のときは src→EQ(hpf→peaking→低域カット)→gain の順に繋ぐ

const LS_VOICE = `multiview.${PROFILE}.voiceBoost`;
const voiceBtn = document.getElementById("voice-boost");
let voiceBoost = localStorage.getItem(LS_VOICE) === "on";

function eqChainFor(m) {
  // 3段の EQ: 200Hz 以下をカット(ゲーム音のドンを落とす)→ 300Hz〜4kHz を
  // 段階的に持ち上げ(声の芯)→ 8kHz 以上をカット(高域ノイズを落とす)
  m.hpf ??= (() => {
    const f = audioCtx.createBiquadFilter();
    f.type = "highpass";
    f.frequency.value = 200;
    f.Q.value = 0.7;
    return f;
  })();
  m.presence ??= (() => {
    const f = audioCtx.createBiquadFilter();
    f.type = "peaking";
    f.frequency.value = 2500;
    f.Q.value = 0.9;
    f.gain.value = 6;
    return f;
  })();
  m.lpf ??= (() => {
    const f = audioCtx.createBiquadFilter();
    f.type = "lowpass";
    f.frequency.value = 8000;
    f.Q.value = 0.7;
    return f;
  })();
  return [m.hpf, m.presence, m.lpf];
}

function syncOutputs() {
  // 出力の前に AudioContext を起こす(起動直後やバックグラウンド復帰後の無音対策)
  if (audioCtx?.state === "suspended") audioCtx.resume().catch(() => { });
  for (const s of slots) {
    if (!s.kind) continue;
    const m = tracker.meters.get(s.id);
    if (!m) continue;
    m.gain ??= audioCtx.createGain();
    const should = !!s.audio?.listen;
    if (should && m.outputConnected !== true) {
      m.gain.gain.value = s.audio.volume / 100;
      m.src.disconnect();
      if (voiceBoost) {
        const [a, b, c] = eqChainFor(m);
        m.src.connect(a); a.connect(b); b.connect(c); c.connect(m.gain);
      } else {
        m.src.connect(m.gain);
      }
      m.gain.connect(audioCtx.destination);
      m.outputConnected = true;
    } else if (!should && m.outputConnected === true) {
      try { m.gain.disconnect(); } catch { }
      m.outputConnected = false;
    } else if (should) {
      m.gain.gain.value = s.audio.volume / 100; // 音量スライダーを反映し続ける
    }
  }
}

// 声強調の ON/OFF。聞いている窓の配線を作り直して即反映する
// (syncOutputs は「未接続→接続」の瞬間しか EQ を組まないため、ここで一度全て外す)
function setVoiceBoost(on) {
  voiceBoost = on;
  localStorage.setItem(LS_VOICE, on ? "on" : "off");
  voiceBtn.setAttribute("aria-pressed", String(on));
  for (const [, m] of tracker.meters) {
    try { m.src?.disconnect(); } catch { }
    try { m.hpf?.disconnect(); } catch { }
    try { m.presence?.disconnect(); } catch { }
    try { m.lpf?.disconnect(); } catch { }
    try { m.gain?.disconnect(); } catch { }
    m.outputConnected = false;
  }
  syncOutputs();
}

function setListen(targetSlot, on) {
  // 🔊はトグル: 押した窓を鳴らす/止める。複数窓を同時に鳴らせる
  targetSlot.audio.listen = on;
  applyAudio(targetSlot);
  const root = grid.querySelector(`.slot[data-id="${targetSlot.id}"]`);
  if (root) root.classList.toggle("listening", on);
  const volInput = root?.querySelector(".slot-vol");
  if (volInput) volInput.value = String(targetSlot.audio.volume);
  saveSlots();
  // 字幕が ON なら新しい窓にもタップを張る(既にある分はそのまま)
  if (captionsOn) attachCaptionTaps();
  // 🔊を押した窓の再生を確実に開始させる(YouTube はビューがミュートだと
  // 再生を開始しないため、player.html 経由で kick を送る)。
  // キャプチャが未確立なら即張って、音が鳴るまでの時間を最小化する
  if (on && desktop) {
    playerCommand(targetSlot, "unMute", []);
    playerCommand(targetSlot, "playVideo", []);
    ensureMeters().then(() => syncOutputs()).catch(() => { });
    for (const delay of [3000, 8000]) {
      setTimeout(() => {
        if (!targetSlot.audio?.listen) return;
        ensureMeters().then(() => syncOutputs()).catch(() => { });
      }, delay);
    }
  }
}

// ── 音声キャプチャ(デスクトップ版)──────────────
// 各ビューの音を受け取り、聞く窓だけスピーカーへ出す(syncOutputs)。
// 自動切替機能は 2026-10-12 に削除(手動の 🔊 切替のみ)。

const tracker = { meters: new Map(), timer: null };
let audioCtx = null;

// ── 字幕(ローカル whisper)────────────────────
// 開いている全ての窓の音声を 6 秒チャンク(16kHz mono PCM)にして main へ送り、
// ローカルの whisper.cpp サーバの結果を窓ごとの字幕ストリップに表示する。
// GPU は 1 チャンク約 0.3 秒なので複数窓同時でも踏んでもらえる。
// 処理中に溜まった音は捨てず、返ってきた直後にまとめて送る
let captionsOn = localStorage.getItem(LS_CAPTIONS) === "on";
const captions = new Map(); // slotId → { proc, sink, accum, accumLen, busy }
const captionsBtn = document.getElementById("captions-btn");

function detachCaptionTap(slotId) {
  const st = captions.get(slotId);
  if (!st) return;
  if (st.proc) {
    st.proc.onaudioprocess = null;
    try { st.proc.disconnect(); } catch { }
    try { st.sink?.disconnect(); } catch { }
  }
  captions.delete(slotId);
}

function attachCaptionTap(slot) {
  detachCaptionTap(slot.id);
  const m = tracker.meters.get(slot.id);
  if (!m || !audioCtx) {
    if (localStorage.getItem("multiview.debug") === "1") console.log("[cap] attach skip (meters未確立):", slot.id);
    return false; // キャプチャ未確立。ensureMeters 後の再呼びで付く
  }
  const capDbg = localStorage.getItem("multiview.debug") === "1";
  const st = { proc: null, sink: null, accum: [], accumLen: 0, busy: false, tick: 0 };
  st.proc = audioCtx.createScriptProcessor(4096, 2, 1);
  st.sink = audioCtx.createGain();
  st.sink.gain.value = 0; // onaudioprocess を回すためのダミー出力(無音)
  m.src.connect(st.proc);
  st.proc.connect(st.sink);
  st.sink.connect(audioCtx.destination);
  const dec = Math.max(1, Math.round(audioCtx.sampleRate / 16000));
  st.proc.onaudioprocess = (e) => {
    if (!captionsOn) return;
    const s = captions.get(slot.id);
    if (!s) return;
    // 窓が消されていたらタップも片付ける
    if (!slots.find(x => x.id === slot.id)) { detachCaptionTap(slot.id); return; }
    const L = e.inputBuffer.getChannelData(0);
    const R = e.inputBuffer.numberOfChannels > 1 ? e.inputBuffer.getChannelData(1) : L;
    if (capDbg) {
      st.tick = (st.tick ?? 0) + 1;
      if (st.tick === 1 || st.tick % 48 === 0) {
        let mx = 0;
        for (let i = 0; i < L.length; i += 8) mx = Math.max(mx, Math.abs(L[i]));
        console.log("[cap] tick", slot.id, "n=" + st.tick, "level", mx.toFixed(3), "accum", s.accumLen);
      }
    }
    for (let i = 0; i < L.length; i += dec) {
      let sum = 0, n = 0;
      for (let j = 0; j < dec && i + j < L.length; j++) { sum += (L[i + j] + R[i + j]) / 2; n++; }
      s.accum.push(n ? sum / n : 0);
      s.accumLen++;
    }
    if (s.accumLen >= 16000 * 6 && !s.busy) sendCaptionChunk(slot.id);
  };
  captions.set(slot.id, st);
  return true;
}

// 全ての窓にタップを張る(既にある分はそのまま)。消えた窓の分も片付ける
function attachCaptionTaps() {
  for (const s of slots) {
    if (!s.kind || s._edit) continue;
    if (!captions.has(s.id)) attachCaptionTap(s);
  }
  for (const id of [...captions.keys()]) {
    if (!slots.find(s => s.id === id)) detachCaptionTap(id);
  }
}

function sendCaptionChunk(slotId) {
  const st = captions.get(slotId);
  if (!st) return;
  // 長く溜まりすぎた場合は直近 12 秒だけ送る
  const total = Math.min(st.accumLen, 16000 * 12);
  const pcm = new Int16Array(total);
  const start = st.accumLen - total;
  for (let i = 0; i < total; i++) {
    const v = Math.max(-1, Math.min(1, st.accum[start + i] ?? 0));
    pcm[i] = v < 0 ? v * 32768 : v * 32767;
  }
  st.accum = [];
  st.accumLen = 0;
  st.busy = true;
  // デバッグ: localStorage の multiview.debug=1 で字幕の送受信をコンソールに出す
  const dbg = localStorage.getItem("multiview.debug") === "1";
  window.multiview.captionChunk(slotId, pcm.buffer)
    .then((r) => { if (dbg) console.log("[cap] chunk ok:", slotId, JSON.stringify(r)); })
    .catch((e) => { if (dbg) console.log("[cap] chunk err:", slotId, e?.message ?? e); })
    .finally(() => {
      st.busy = false;
      if (captionsOn && st.accumLen >= 16000 * 6) sendCaptionChunk(slotId);
    });
}

function setCaptions(on) {
  captionsOn = on;
  localStorage.setItem(LS_CAPTIONS, on ? "on" : "off");
  captionsBtn.setAttribute("aria-pressed", String(on));
  if (!on) {
    for (const id of [...captions.keys()]) detachCaptionTap(id);
    window.multiview.captionActive?.(false);
    return;
  }
  if (!desktop) { captionsOn = false; return; }
  window.multiview.captionActive?.(true);
  // 初回はエンジン(whisper.cpp+モデル)を自動取得し、サーバの準備(モデルロード)が
  // 整ってからタップを張る。重いロードを再生中の途中に掛けないため
  captionsBtn.disabled = true;
  toast("字幕エンジンを準備しています(初回は数百MBのダウンロード)…");
  window.multiview.captionEngine?.()
    .then(() => window.multiview.captionPrewarm?.())
    .then((r) => {
      if (!r?.ok) throw new Error(r?.error ?? "engine");
      // 古い player.html のビュー(字幕対応が無い)は一回だけ再読み込みする
      return window.multiview.captionRepair?.().then(() => {
        attachCaptionTaps();
        // 再読み込み直後のビューにもタップを張る
        setTimeout(() => { if (captionsOn) attachCaptionTaps(); }, 3000);
        toast("字幕を開始しました(開いている全ての窓を文字起こしします)");
      });
    })
    .catch((e) => {
      toast("字幕エンジンの準備に失敗しました: " + (e?.message ?? e));
      setCaptions(false);
    })
    .finally(() => { captionsBtn.disabled = false; });
}
captionsBtn.addEventListener("click", () => setCaptions(!captionsOn));

// Web 版には preload(window.multiview)が無い。multiview 自体の有無を先に見ないと
// オプショナルチェーンが効かず TypeError で初期化が止まる
window.multiview?.onToast?.((message) => toast(message));

async function ensureMeters() {
  const ids = await window.multiview.captureIds();
  const idSet = new Set(ids.map(i => i.id));
  for (const { id, sourceId } of ids) {
    if (tracker.meters.has(id)) continue;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: sourceId } },
      });
      audioCtx ??= new AudioContext();
      // AudioContext はユーザー操作なしで作ると suspended のままになる(起動直後の
      // 無音の原因)。resume を掛けてから使う
      if (audioCtx.state === "suspended") audioCtx.resume().catch(() => { });
      const src = audioCtx.createMediaStreamSource(stream);
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 1024;
      analyser.smoothingTimeConstant = 0.5;
      src.connect(analyser); // destination には繋がない(出力は syncOutputs が行う)
      tracker.meters.set(id, {
        stream, src, analyser,
        buf: new Float32Array(analyser.frequencyBinCount),
        outputConnected: false, gain: null,
      });
    } catch (e) {
      console.error("multiview: meter capture failed:", e?.message ?? e);
    }
  }
  // 消えたビューのメーターを止める(ノードも切り離して GC できるようにする)
  for (const [id, m] of [...tracker.meters]) {
    if (!idSet.has(id)) {
      tracker.meters.delete(id);
      m.stream.getTracks().forEach(t => t.stop());
      m.src.disconnect();
    }
  }
}

// デバッグ用: コンソール(__mvDebug())からキャプチャ状態を確認する
window.__mvDebug = () => ({
  audioCtxState: audioCtx?.state ?? "none",
  meters: [...tracker.meters].map(([id, m]) => ({
    id: id.slice(0, 8),
    output: m.outputConnected,
  })),
});

// ── Twitch 窓サイズ連動品質(Web 版のみ)────────
// 窓が小さいほど低品質を指定してメモリと帯域を削る。YouTube は品質 API が廃止済みのため対象外。
// デスクトップ版は player.html の iframe 幅が常時一定のため対象外(将来対応)。

const TW_WIDTH_STEPS = [
  [420, "360p"],
  [680, "480p"],
  [1120, "720p"],
];

function wireQualitySync(slot, root) {
  if (desktop || slot.kind !== "twitch") return;
  let last = null;
  let timer = null;
  const apply = () => {
    timer = null;
    const stage = root.querySelector(".slot-stage");
    const q = TW_WIDTH_STEPS.find(([max]) => stage.clientWidth < max)?.[1] ?? "auto";
    if (q !== last) {
      last = q;
      playerCommand(slot, "setQuality", [q]);
    }
  };
  new ResizeObserver(() => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(apply, 1500);
  }).observe(root);
  setTimeout(apply, 3000);
}

// ── 描画 ─────────────────────────────────────

function renderAll() {
  grid.replaceChildren(...slots.map(renderSlot));
  emptyHint.hidden = slots.length > 0;
  pushLayout();
}

// 1 スロット分の DOM を作る。全再描画すると動画が巻き戻るため、
// 追加・変更時はこの関数の戻り値で該当要素だけ差し替える。
function renderSlot(slot) {
  const root = template.content.firstElementChild.cloneNode(true);
  root.dataset.id = slot.id;
  root.classList.toggle("listening", slot.audio?.listen === true);

  const label = root.querySelector(".slot-label");
  const player = root.querySelector(".slot-player");
  const form = root.querySelector(".slot-form");
  const input = root.querySelector(".slot-input");
  const error = root.querySelector(".slot-error");
  const iframe = root.querySelector(".slot-iframe");
  const volInput = root.querySelector(".slot-vol");
  const listenBtn = root.querySelector(".slot-listen");
  const chatBtn = root.querySelector(".slot-chat");
  // デスクトップ版の 💬: YouTube=live_chat ポップアップ、Twitch=本家チャットを開く。
  // Twitch VOD にはコメントが無いため対象外(main 側は両 kind の購読に対応済み)
  if (desktop && (slot.kind === "youtube" || (slot.kind === "twitch" && !slot.video))) chatBtn.hidden = false;  const moveBtn = root.querySelector(".slot-move");
  if (desktop) moveBtn.hidden = false;

  // 別ウィンドウへの移動メニュー(デスクトップ版のみ)。
  // メニューは HTML なので開いている間ビューを隠す(放置すると動画の下に沈む)
  moveBtn?.addEventListener("click", async () => {
    if (!desktop) return;
    // 既存のメニューが開いていたら閉じる(トグル)
    if (document.getElementById("move-menu")) { closeMoveMenu(); return; }
    const menu = document.createElement("div");
    menu.id = "move-menu";
    menu.className = "login-menu move-menu";
    // 移動先候補: 開いている他ウィンドウのプロファイル(+新しいウィンドウ)。
    // 閉じた窓の残り香(profile キーだけ残存)を選ぶと窓がどこにも現れないので
    // 開いている窓だけに絞る
    let openSet = null;
    try { openSet = new Set(await window.multiview.openProfiles()); } catch { }
    const profiles = new Set();
    for (let i = 0; i < localStorage.length; i++) {
      const m = localStorage.key(i)?.match(/^multiview\.([\w-]+)\.slots\.v2$/);
      if (m && m[1] !== PROFILE && (openSet === null || openSet.has(m[1]))) profiles.add(m[1]);
    }
    const mkItem = (label, fn) => {
      const b = document.createElement("button");
      b.className = "btn btn-secondary";
      b.textContent = label;
      b.addEventListener("click", fn);
      menu.append(b);
    };
    for (const p of profiles) {
      mkItem(p === "default" ? "既定のウィンドウ" : `ウィンドウ ${p}`, () => moveSlotTo(slot, p, root));
    }
    mkItem("新しいウィンドウへ", async () => {
      closeMoveMenu();
      const { profile } = await window.multiview.newWindow();
      await new Promise(r => setTimeout(r, 600)); // 新窓の初回読み込み後に反映させる
      appendSlotToProfile(slot, profile);
      window.multiview.reloadProfile(profile);
      removeFromWindow(slot, root);
      toast(`新しいウィンドウ(${profile})へ移動しました`);
    });
    beginMenuOverlay();
    loginBtn.after(menu);
    setTimeout(closeMoveMenu, 8000);
  });

  function closeMoveMenu() {
    document.getElementById("move-menu")?.remove();
    endMenuOverlay();
  }

  function moveSlotTo(slot, targetProfile, root) {
    closeMoveMenu();
    appendSlotToProfile(slot, targetProfile);
    // 開いている移動先へは再読み込みで即反映させる(これが無いと
    // localStorage に書くだけで画面には現れない)
    window.multiview.reloadProfile(targetProfile);
    removeFromWindow(slot, root);
    toast(`${targetProfile === "default" ? "既定" : targetProfile} ウィンドウへ移動しました`);
  }

  function appendSlotToProfile(slot, targetProfile) {
    // 移動先の localStorage(同一オリジンなので全ウィンドウ共通)に追加
    const key = `multiview.${targetProfile}.slots.v2`;
    const arr = JSON.parse(localStorage.getItem(key) ?? "[]");
    arr.push({ ...normalizeSlot(slot), id: crypto.randomUUID(), audio: { volume: slot.audio?.volume ?? 100, listen: false } });
    localStorage.setItem(key, JSON.stringify(arr));
  }

  function removeFromWindow(slot, root) {
    if (desktop) window.multiview.chatRemoveSlot(slot.id); // コメントパネルも掃除
    slots = slots.filter(s => s.id !== slot.id);
    saveSlots();
    root.remove();
    emptyHint.hidden = slots.length > 0;
    pushLayout();
  }

  // 自由配置: バー(ボタン以外)ドラッグ=移動、右下グリップ=リサイズ
  root.querySelector(".slot-bar").addEventListener("pointerdown", (e) => {
    if (!freeMode || e.button !== 0) return;
    if (e.target.closest("button, input")) return;
    startArrangeDrag(slot, root, e, false);
  });
  root.querySelector(".slot-grip").addEventListener("pointerdown", (e) => {
    if (!freeMode || e.button !== 0) return;
    startArrangeDrag(slot, root, e, true);
  });
  if (freeMode && slot.rect) applyFreeRect(root, slot);

  const showPlayer = () => {
    slot._edit = false;
    label.textContent = slotLabel(slot);
    if (desktop) {
      // プレイヤーは WebContentsView が担う(main へ矩形を送る)。iframe は使わない。
      // ここではまだ DOM 未接続のことがあるため矩形送信(pushLayout)は呼び出し側で行う
      iframe.remove();
    } else {
      iframe.src = buildEmbedUrl(slot);
    }
    player.hidden = false;
    form.hidden = true;
    volInput.value = String(slot.audio?.volume ?? 80);
    if (slot.audio?.listen) applyAudio(slot);
    wireQualitySync(slot, root);
  };

  if (slot.kind && !slot._edit) showPlayer();

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const parsed = parseSource(input.value);
    if (!parsed) {
      error.hidden = false;
      return;
    }
    error.hidden = true;
    Object.assign(slot, parsed, { audio: normalizeSlot(slot).audio });
    saveSlots();
    showPlayer();
    pushLayout();
  });

  input.addEventListener("input", () => { error.hidden = true; });

  listenBtn.addEventListener("click", () => {
    setListen(slot, !slot.audio.listen);
  });

  // コメントパネル: 動画の右側 30% をコメント領域として空ける。
  // Twitch/YouTube とも本家のポップアップページをビューで読む。
  // Twitch VOD にはコメントがないため 💬 自体を出さない
  chatBtn?.addEventListener("click", async () => {
    if (!desktop || !slot.kind || (slot.kind === "twitch" && slot.video)) return;
    const on = !slot.chatOpen;
    slot.chatOpen = on;
    chatBtn.classList.toggle("chat-open", on);
    if (on) {
      const payload = slot.kind === "youtube"
        ? { kind: "youtube", videoId: slot.videoId }
        : { kind: "twitch", channel: slot.channel };
      await window.multiview.chatSubscribe(slot.id, payload);
    } else {
      await window.multiview.chatUnsubscribe(slot.id);
    }
    pushLayout();
  });

  volInput.addEventListener("input", () => {
    slot.audio.volume = Number(volInput.value);
    if (desktop) {
      syncOutputs(); // 聞いている窓の GainNode 音量を更新
    } else if (slot.kind === "youtube") {
      playerCommand(slot, "setVolume", [slot.audio.volume]);
    } else if (slot.audio.listen) {
      playerCommand(slot, "setVolume", [slot.audio.volume / 100]);
    }
    clearTimeout(volInput._save);
    volInput._save = setTimeout(saveSlots, 400);
  });

  root.querySelector(".slot-reload").addEventListener("click", () => {
    if (!slot.kind) return;
    if (desktop) {
      window.multiview.reloadSlot(slot.id);
    } else {
      iframe.src = buildEmbedUrl(slot);
      setTimeout(() => { if (slot.audio?.listen) applyAudio(slot); }, 3000);
    }
  });

  root.querySelector(".slot-edit").addEventListener("click", () => {
    slot._edit = true;
    if (!desktop) iframe.src = "about:blank";
    player.hidden = true;
    form.hidden = false;
    input.value = "";
    input.focus();
    pushLayout();
  });

  root.querySelector(".slot-close").addEventListener("click", () => {
    if (desktop) window.multiview.chatRemoveSlot(slot.id); // コメントパネルも掃除
    slots = slots.filter(s => s.id !== slot.id);
    saveSlots();
    root.remove();
    emptyHint.hidden = slots.length > 0;
    pushLayout();
  });

  return root;
}

// ── アーカイブパネル(デスクトップ版)──────────────
// 監視中の YouTube チャンネルの最近の動画を一覧し、窓に開く。
// 開くときに配信開始時刻(startTimestamp)を取得して slot.syncStartTs に保存。
// 「同期」パネルがこの時刻を使って実時刻合わせをする。

const LS_ARCHIVE = `multiview.${PROFILE}.archiveChannel`;

function openArchiveSlot(source) {
  // Twitch のアーカイブ(VOD)と YouTube の動画でスロットの形が違う
  const slot = source.kind === "twitch"
    ? { id: crypto.randomUUID(), kind: "twitch", video: source.videoId, audio: { volume: 100, listen: false } }
    : { id: crypto.randomUUID(), kind: "youtube", videoId: source.videoId, audio: { volume: 100, listen: false } };
  // addSlot/open-live と同じく自由配置では矩形を確保する(無いとドラッグが
  // slot.rect(undefined) への代入で TypeError になり動かせない)
  ensureFreeRect(slot);
  slots.push(slot);
  saveSlots();
  grid.append(renderSlot(slot));
  emptyHint.hidden = true;
  pushLayout();
  return slot;
}

function initArchivePanel() {
  const backdrop = document.getElementById("archive-backdrop");
  const listEl = document.getElementById("archive-list");

  async function render() {
    const watchData = await window.multiview.watchList();
    // YouTube チャンネルに加えて Twitch(アーカイブ=VOD)も出す
    const channels = (watchData.list ?? []).filter(w =>
      (w.kind === "youtube" && w.channelId) || (w.kind === "twitch" && w.channel));
    if (!channels.length) {
      listEl.replaceChildren(Object.assign(document.createElement("p"), { className: "watch-empty", textContent: "監視中のチャンネルがありません。" }));
      return;
    }
    const last = localStorage.getItem(LS_ARCHIVE);
    listEl.replaceChildren();
    for (const ch of channels) {
      const key = ch.kind === "twitch" ? ch.channel : ch.channelId;
      const head = document.createElement("button");
      head.className = "arch-channel" + (key === last ? " open" : "");
      head.textContent = (ch.label ?? key) + " ▸";
      listEl.append(head);
      const body = document.createElement("div");
      body.className = "arch-videos";
      listEl.append(body);
      // クリック展開のリスナーは全チャンネルに付ける(自動展開される1人だけに
      // 付けると、他のヘッダを押しても何も起こらない)
      head.addEventListener("click", async () => {
        listEl.querySelectorAll(".arch-videos").forEach(v => { v.replaceChildren(); });
        listEl.querySelectorAll(".arch-channel").forEach(h => h.classList.remove("open"));
        head.classList.add("open");
        localStorage.setItem(LS_ARCHIVE, key);
        await fillVideos(body, ch);
      });
      if (key !== last && listEl.querySelectorAll(".arch-channel.open").length) continue;
      await fillVideos(body, ch);
    }
  }

  async function fillVideos(body, ch) {
    body.append(Object.assign(document.createElement("p"), { className: "watch-empty", textContent: "読み込み中…" }));
    try {
      const vids = await window.multiview.archiveList(ch);
      body.replaceChildren();
      for (const v of vids) {
        const row = document.createElement("div");
        row.className = "arch-video";
        const meta = document.createElement("div");
        meta.className = "arch-meta";
        const t = document.createElement("span");
        t.className = "arch-title";
        t.textContent = v.title;
        const d = document.createElement("span");
        d.className = "arch-date";
        const pd = new Date(v.published);
        d.textContent = `${pd.getMonth() + 1}/${pd.getDate()} ${String(pd.getHours()).padStart(2, "0")}:${String(pd.getMinutes()).padStart(2, "0")}`;
        meta.append(d, t);
        const open = document.createElement("button");
        open.className = "btn btn-secondary btn-small";
        open.textContent = "開く";
        open.addEventListener("click", async () => {
          const slot = openArchiveSlot({ kind: ch.kind, videoId: v.videoId });
          if (slot.kind === "youtube") {
            // 配信開始時刻は時間同期(YouTube 窓)用。Twitch VOD は対象外
            const ts = await window.multiview.videoStartTs(v.videoId);
            if (ts) { slot.syncStartTs = ts; saveSlots(); }
          }
          toast("アーカイブを開きました");
        });
        row.append(meta, open);
        body.append(row);
      }
    } catch (e) {
      body.replaceChildren(Object.assign(document.createElement("p"), { className: "watch-empty", textContent: "取得に失敗しました: " + (e?.message ?? e) }));
    }
  }

  document.getElementById("archive-btn").addEventListener("click", () => {
    backdrop.hidden = false;
    window.multiviewSetViews?.(true); // モーダルを前面に出す(ビューを退ける)
    render();
  });
  document.getElementById("archive-close").addEventListener("click", () => {
    backdrop.hidden = true;
    window.multiviewSetViews?.(false);
  });
  backdrop.addEventListener("click", (e) => {
    if (e.target === backdrop) { backdrop.hidden = true; window.multiviewSetViews?.(false); }
  });
}

// ── 時間同期パネル(デスクトップ版)──────────────
// 「見たい瞬間の実時刻」を指定すると、開いている YouTube 窓がそれぞれの
// 配信開始時刻(slot.syncStartTs)からの差分へ自動シークする。

let syncAlignAt = 0;        // 最後に揃えた時刻(Date.now()/1000)
let syncTarget = 0;         // そのとき指定された実時刻(エポック秒)
let syncTimer = null;

function fmtTime(sec) {
  if (!Number.isFinite(sec)) return "--:--";
  sec = Math.max(0, Math.round(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return (h ? `${h}:${String(m).padStart(2, "0")}` : `${m}`) + `:${String(s).padStart(2, "0")}`;
}

function toLocalInputValue(epochSec) {
  const d = new Date(epochSec * 1000);
  const p = (n, i = 2) => String(n).padStart(i, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function initSyncPanel() {
  const backdrop = document.getElementById("sync-backdrop");
  const slotsEl = document.getElementById("sync-slots");
  const targetEl = document.getElementById("sync-target");

  const ytSlots = () => slots.filter(s => s.kind === "youtube" && s.videoId);

  function renderRows() {
    const rows = ytSlots();
    if (!rows.length) {
      slotsEl.replaceChildren(Object.assign(document.createElement("p"), { className: "watch-empty", textContent: "開いている YouTube 窓がありません。" }));
      return;
    }
    slotsEl.replaceChildren();
    for (const s of rows) {
      const row = document.createElement("div");
      row.className = "sync-row";
      row.dataset.id = s.id;
      const label = document.createElement("span");
      label.className = "sync-label";
      label.textContent = slotLabel(s);
      const start = document.createElement("span");
      start.className = "sync-start";
      start.textContent = s.syncStartTs
        ? "開始 " + new Date(s.syncStartTs * 1000).toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })
        : "開始時刻不明(アーカイブパネルから開くと取得できます)";
      const time = document.createElement("span");
      time.className = "sync-time";
      time.textContent = "--:--";
      time.dataset.time = "";
      const nudge = (delta) => async () => {
        const st = await window.multiview.playerState(s.id);
        if (!st) return;
        playerCommand(s, "seekTo", [Math.max(0, (st.time ?? 0) + delta), true]);
      };
      const mk = (txt, delta) => {
        const b = document.createElement("button");
        b.className = "btn btn-secondary btn-small";
        b.textContent = txt;
        b.addEventListener("click", nudge(delta));
        return b;
      };
      const pp = document.createElement("button");
      pp.className = "btn btn-secondary btn-small";
      pp.textContent = "▶/⏸";
      pp.addEventListener("click", async () => {
        const st = await window.multiview.playerState(s.id);
        playerCommand(s, st?.playing ? "pauseVideo" : "playVideo", []);
      });
      row.append(label, start, time, mk("-60", -60), mk("-10", -10), mk("+10", 10), mk("+60", 60), pp);
      slotsEl.append(row);
    }
  }

  async function tick() {
    for (const row of slotsEl.querySelectorAll(".sync-row")) {
      const s = slots.find(x => x.id === row.dataset.id);
      if (!s) continue;
      const st = await window.multiview.playerState(s.id);
      const el = row.querySelector(".sync-time");
      if (el && st) el.textContent = fmtTime(st.time) + " / " + fmtTime(st.duration);
    }
  }

  // 待機再生のタイマー(再アライン時に前の予定をcancelする)
  let syncTimers = [];

  function align(resync = false) {
    let target = resync
      ? syncTarget + (Date.now() / 1000 - syncAlignAt)
      : Math.floor(new Date(targetEl.value).getTime() / 1000);
    if (!Number.isFinite(target)) { toast("時刻を指定してください"); return; }
    syncTarget = target;
    syncAlignAt = Date.now() / 1000;
    for (const t of syncTimers) clearTimeout(t);
    syncTimers = [];
    const now = Date.now() / 1000;
    let started = 0, waiting = 0;
    for (const s of ytSlots()) {
      if (!s.syncStartTs) continue;
      const offset = target - s.syncStartTs;
      // 実時刻がまだ目標に届いていない場合は目標時刻まで待ってから開始
      const untilTarget = Math.max(0, target - now);
      // setTimeout の待機は 2^31-1 ミリ秒(約24.8日)が上限。超える指定は
      // オーバーフローで即時発火するため、上限に切り詰めて残りを再待機する
      const schedule = (delaySec, fn) => {
        const fire = (remainMs) => {
          const delay = Math.min(remainMs, 2_147_483_647);
          syncTimers.push(setTimeout(() => {
            if (remainMs - delay > 0) return fire(remainMs - delay);
            // 待機中に窓が閉じられていたら無視
            if (!slots.includes(s)) return;
            fn();
          }, delay));
        };
        fire(delaySec * 1000);
      };
      if (offset < 0) {
        // 指定時刻がこの配信の開始より前: 配信開始時刻が来たら第1秒から再生
        waiting++;
        schedule(untilTarget + -offset, () => {
          playerCommand(s, "seekTo", [0, true]);
          playerCommand(s, "playVideo", []);
        });
      } else {
        started++;
        schedule(untilTarget, () => {
          playerCommand(s, "seekTo", [offset, true]);
          playerCommand(s, "playVideo", []);
        });
      }
    }
    const targetStr = new Date(target * 1000).toLocaleTimeString("ja-JP");
    toast(waiting
      ? `${targetStr} に揃えました(開始前の窓 ${waiting} 本は順次自動再生)`
      : `${targetStr} に揃えました`);
  }

  document.getElementById("sync-btn").addEventListener("click", () => {
    backdrop.hidden = false;
    window.multiviewSetViews?.(true);
    if (!targetEl.value) {
      // 初期値: 開いている窓の最も新しい配信開始時刻
      const newest = Math.max(0, ...ytSlots().map(s => s.syncStartTs ?? 0));
      targetEl.value = toLocalInputValue(newest || Date.now() / 1000);
    }
    renderRows();
    clearInterval(syncTimer);
    syncTimer = setInterval(tick, 1000);
  });
  document.getElementById("sync-close").addEventListener("click", () => {
    backdrop.hidden = true;
    window.multiviewSetViews?.(false);
    clearInterval(syncTimer);
  });
  backdrop.addEventListener("click", (e) => {
    if (e.target === backdrop) {
      backdrop.hidden = true;
      window.multiviewSetViews?.(false);
      clearInterval(syncTimer);
    }
  });
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !backdrop.hidden) {
      backdrop.hidden = true;
      window.multiviewSetViews?.(false);
      clearInterval(syncTimer);
    }
  });
  document.getElementById("sync-align").addEventListener("click", () => align(false));
  document.getElementById("sync-resync").addEventListener("click", () => align(true));
  document.getElementById("sync-playall").addEventListener("click", () => {
    for (const s of ytSlots()) playerCommand(s, "playVideo", []);
  });
  document.getElementById("sync-pauseall").addEventListener("click", () => {
    for (const s of ytSlots()) playerCommand(s, "pauseVideo", []);
  });
}
// スロットの視聴領域(.slot-stage)の矩形を main へ送り、WebContentsView を配置させる。
// rect を 1 つも送らない(空配列)とビューが全て隠れる。監視パネルなど
// モーダルを前面に出したいときは hideViews=true で呼ぶ。

function pushLayoutData() {
  // ドラッグ中は掴んだ窓(_arranging)だけビューを生かし、他は一時非表示にする
  const arranging = desktop && slots.some(s => s._arranging);
  // Ctrl+ズーム(zoomFactor≠1)では getBoundingClientRect(CSS px)とビューの
  // setBounds(DIP)が倍率ぶんずれる。測定値を CSS px のまま計算し、main へ送る
  // 矩形は最後に DIP へ換算する(ズームで innerWidth が変わるため resize イベントの
  // pushLayout 再送で追従する。Web 版は preload が無いので常に 1)
  const zf = (desktop && window.multiview.getZoomFactor) ? window.multiview.getZoomFactor() : 1;
  return slots
    .filter(s => s.kind && !s._edit)
    .map(s => {
      const root = grid.querySelector(`.slot[data-id="${s.id}"]`);
      const stage = root?.querySelector(".slot-stage");
      const r = stage?.getBoundingClientRect();
      if (!stage || !r || r.width < 2) return null;
      const rect = { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) };
      // 自由配置: 右下のサイズ変更グリップを HTML として出すため、ビューを内側へ
      // 細める(Web 版は CSS の .grid.free .slot-player が同じ値で細める)
      if (freeMode) {
        rect.width = Math.max(80, rect.width - FREE_GUT);
        rect.height = Math.max(60, rect.height - FREE_GUT);
      }
      // コメントパネル(動画の右 30%)。開いている窓は動画幅を狭め、パネルを右に置く
      let chatRect = null;
      if (s.chatOpen && desktop) {
        const chatW = Math.min(280, Math.round(rect.width * 0.3));
        rect.width -= chatW;
        chatRect = { x: rect.x + rect.width, y: rect.y, width: chatW, height: rect.height };
      }
      const dip = (v) => Math.round(v * zf);
      if (chatRect) {
        window.multiview.chatSetBounds(s.id, {
          x: dip(chatRect.x), y: dip(chatRect.y), width: dip(chatRect.width), height: dip(chatRect.height),
        });
      }
      return {
        id: s.id, kind: s.kind, videoId: s.videoId, channel: s.channel, video: s.video,
        hide: arranging && !s._arranging, wait: !!s.wait,
        rect: { x: dip(rect.x), y: dip(rect.y), width: dip(rect.width), height: dip(rect.height) },
      };
    })
    .filter(Boolean);
}

let viewsHidden = false;

let layoutScheduled = false;

function pushLayout() {
  if (!desktop || layoutScheduled) return;
  // スクロール/リサイズ/ドラッグで連続発火するため rAF で合流させる。
  // 以前の 100ms debounce だとビューの再配置がスクロールに追いつかず、
  // 動画が古い位置に一瞬残る(残像)のでフレーム単位にした
  layoutScheduled = true;
  requestAnimationFrame(() => {
    layoutScheduled = false;
    window.multiview.setSlots({ hidden: viewsHidden, list: pushLayoutData() })
      .catch(e => console.error("multiview: setSlots failed", e));
  });
}

// ドラッグ専用の同期送信。rAF 合流+非同期 IPC だとビューの追従が 1 フレーム
// 遅れて「動画が間をおいてついてくる」ように見えるため、ドラッグ中は入力処理内で
// setBounds を済ませ same フレームに反映させる。Chromium が pointermove を
// フレーム単位に合流するため送信は高々毎フレーム 1 回
function pushLayoutSync() {
  if (!desktop) return;
  // プリロードが古い(Ctrl+R で renderer だけ新しくなった)場合に備える
  if (!window.multiview.setSlotsSync) { pushLayout(); return; }
  try {
    window.multiview.setSlotsSync({ hidden: viewsHidden, list: pushLayoutData() });
  } catch (e) {
    console.error("multiview: setSlotsSync failed", e);
  }
}

// モーダル(監視パネル)を出している間はビューを隠す。閉じたら戻す
// (watch.js からは window.multiviewSetViews 経由で呼ばれる)
window.multiviewSetViews = setViewsHidden;

// HTML メニュー(移動/ログイン)もビューの下に沈むため、開いている間だけ
// ビューを隠す(パネルと同じ方式)。カウンタで複数メニューの重なりを吸収する
let menuOverlayCount = 0;
function beginMenuOverlay() {
  menuOverlayCount++;
  setViewsHidden(true);
}
function endMenuOverlay() {
  menuOverlayCount = Math.max(0, menuOverlayCount - 1);
  if (menuOverlayCount === 0) setViewsHidden(false);
}

function setViewsHidden(hidden) {
  if (viewsHidden === hidden) return;
  viewsHidden = hidden;
  // 開閉は即時反映させる。rAF 経由(pushLayout)だと窓が他の窓の後ろ(occluded)の
  // ときに rAF が止まり、隠す指示が飛ばずメニューが動画の下に沈むことがある
  pushLayoutSync();
}

window.addEventListener("resize", () => pushLayout());
window.addEventListener("scroll", () => pushLayout(), { passive: true });

// ── 自由配置 ─────────────────────────────────
// 窓の位置・サイズを自由に変えられるモード。位置/サイズはスロットごとに
// 保存し(rect、slots.v2 に入る)、再起動後も復元する。
// バーをドラッグで移動、右下のグリップをドラッグでリサイズ。
// ドラッグ中はビューを一時的に隠す。WebContentsView は常に HTML の前面に
// 重なるため、隠さないと動画の上に来たカーソルイベントをビューに吸われて
// ドラグが途中で止まる。隠している間も再生は続く(モーダルと同じ方式)

let freeMode = false;
const FREE_GUT = 14; // ビューを内側へ細める量(グリップを出すHTML帯の幅)
let arrangeZ = 1; // 掴んだ窓のHTMLを他のスロットより前面に出す(ビューはIPCで前面化)

const freeBtn = document.getElementById("free-layout");

function applyFreeRect(root, slot) {
  if (!root || !slot.rect) return;
  root.style.left = `${slot.rect.x}px`;
  root.style.top = `${slot.rect.y}px`;
  root.style.width = `${slot.rect.w}px`;
  root.style.height = `${slot.rect.h}px`;
}

// 新規スロットの初期矩形。置き済みの数からカスケード配置する。
// 列数は「幅 w の窓が並び切る数」に制限する。固定3列だと既定幅(約1200px)で
// 2列目が右端クランプを受け、1つ目(x=16..)と約60-110px 重なってしまう
function ensureFreeRect(slot) {
  if (!freeMode || slot.rect) return;
  const cw = grid.clientWidth || 1200;
  const w = Math.min(640, Math.max(320, cw - 32));
  const h = Math.round(w * 9 / 16) + 34; // 16:9 + 操作バー
  const cols = Math.max(1, Math.floor((cw - 32 + 12) / (w + 12)));
  const placed = slots.filter(s => s.rect).length;
  const col = placed % cols;
  const row = Math.floor(placed / cols);
  slot.rect = {
    x: Math.max(16, Math.min(16 + col * (w + 12), cw - w - 16)),
    y: 16 + row * (h + 12),
    w,
    h,
  };
}

function updateFreeCanvasHeight() {
  if (!freeMode) { grid.style.minHeight = ""; return; }
  let bottom = 0;
  for (const s of slots) if (s.rect) bottom = Math.max(bottom, s.rect.y + s.rect.h);
  grid.style.minHeight = `${bottom + 16}px`;
}

function setFreeMode(on, initial = false) {
  if (freeMode === on && !initial) return;
  freeMode = on;
  localStorage.setItem(LS_FREE, on ? "1" : "0");
  freeBtn.setAttribute("aria-pressed", String(on));
  // 列数は自由配置では効かないので触れなくする
  segmented.style.opacity = on ? "0.4" : "";
  segmented.style.pointerEvents = on ? "none" : "";
  segmented.title = on ? "自由配置では使えません" : "";
  if (on) {
    const gr = grid.getBoundingClientRect();
    const cw = grid.clientWidth || 1200;
    for (const s of slots) {
      if (s.rect) {
        // 別サイズのウィンドウから移動(⇥)された矩形が画面外にはみ出さないよう丸める
        if (s.rect.x > cw - 80) s.rect.x = Math.max(16, cw - s.rect.w - 16);
        if (s.rect.x < 0) s.rect.x = 16;
        if (s.rect.y < 0) s.rect.y = 16;
        continue;
      }
      // 矩形を持たないスロット(グリッドモードで追加したもの)は現在位置を初期矩形に
      // 変換する。.free クラスを付ける「前」に測る(適用後は絶対配置で崩れてしまう)
      const root = grid.querySelector(`.slot[data-id="${s.id}"]`);
      const r = root?.getBoundingClientRect();
      s.rect = r && r.width > 2
        ? { x: Math.round(r.left - gr.left), y: Math.round(r.top - gr.top), w: Math.round(r.width), h: Math.round(r.height) }
        : { x: 16, y: 16, w: 640, h: 360 + 34 };
    }
    grid.classList.toggle("free", on);
    for (const s of slots) applyFreeRect(grid.querySelector(`.slot[data-id="${s.id}"]`), s);
  } else {
    grid.classList.toggle("free", on);
    for (const root of grid.children) {
      root.style.left = root.style.top = root.style.width = root.style.height = "";
    }
  }
  updateFreeCanvasHeight();
  pushLayout();
}

freeBtn.addEventListener("click", () => setFreeMode(!freeMode));

// ── 画面端スナップ(Windows の Aero スナップ相当)──
// ドラッグ中にカーソルをアプリ窓の左右端に寄せると半分幅、上端に寄せると全幅の
// プレビューを出す。そのままドロップするとその矩形に吸い付く(配置も保存される)
const SNAP_EDGE = 12;

function toolbarBottomPx() {
  return document.querySelector(".toolbar")?.getBoundingClientRect().bottom ?? 52;
}

// スナップ先の矩形(viewport 座標=プレビュー表示用)。
// 角(tl/tr/bl/br)は 1/4、左右端は半分、上端中央は全幅
function snapViewportRect(zone) {
  const y0 = toolbarBottomPx() + 8;
  const h = window.innerHeight - 16 - y0;
  const w = window.innerWidth - 32;
  const halfW = Math.round((w - 12) / 2);
  const halfH = Math.round((h - 12) / 2);
  if (zone === "left") return { x: 16, y: y0, width: halfW, height: Math.round(h) };
  if (zone === "right") return { x: 16 + halfW + 12, y: y0, width: halfW, height: Math.round(h) };
  if (zone === "top") return { x: 16, y: y0, width: Math.round(w), height: Math.round(h) };
  const isR = zone === "tr" || zone === "br";
  const isB = zone === "bl" || zone === "br";
  return { x: isR ? 16 + halfW + 12 : 16, y: isB ? y0 + halfH + 12 : y0, width: halfW, height: halfH };
}

function snapZoneFor(cx, cy) {
  const y0 = toolbarBottomPx();
  const nearL = cx <= SNAP_EDGE;
  const nearR = cx >= window.innerWidth - SNAP_EDGE;
  const nearT = cy <= y0 + SNAP_EDGE;
  const nearB = cy >= window.innerHeight - SNAP_EDGE;
  if (nearL && nearT) return "tl";
  if (nearR && nearT) return "tr";
  if (nearL && nearB) return "bl";
  if (nearR && nearB) return "br";
  if (nearL) return "left";
  if (nearR) return "right";
  if (nearT) return "top";
  return null;
}

function showSnapPreview(zone) {
  let el = document.getElementById("snap-preview");
  if (!zone) { el?.remove(); return; }
  if (!el) {
    el = document.createElement("div");
    el.id = "snap-preview";
    document.body.append(el);
  }
  const r = snapViewportRect(zone);
  el.style.left = `${r.x}px`;
  el.style.top = `${r.y}px`;
  el.style.width = `${r.width}px`;
  el.style.height = `${r.height}px`;
}

// スナップ確定: viewport 座標からキャンバス座標(slot.rect)へ変換する
function applySnap(slot, zone) {
  const gr = grid.getBoundingClientRect();
  const r = snapViewportRect(zone);
  slot.rect = { x: Math.round(r.x - gr.left), y: Math.round(r.y - gr.top), w: r.width, h: r.height };
}

// 移動(バー)/リサイズ(グリップ)の共通ドラッグ処理。
// デスクトップでは掴んだ窓に _arranging を付けて他のビューだけ一時非表示にする
// (=掴んだ窓の動画は生きたまま動く。全てを隠すと Windows らしさが消えるため)。
// 掴んだ窓のビューは HTML より前面のネイティブ層なので、カーソルが自分の動画に
// 滑り落ちた瞬間だけイベントを吸われる(次にバーに戻れば再開する)。
// 移動中は画面端スナップを判定し、ドロップで吸い付く
function startArrangeDrag(slot, root, e, resize) {
  const startX = e.clientX;
  const startY = e.clientY;
  const r0 = { ...slot.rect };
  const pid = e.pointerId;
  let zone = null;
  try { root.setPointerCapture(pid); } catch { /* 既に解放済み */ }
  root.classList.add("arranging-slot");
  root.style.zIndex = String(++arrangeZ);
  document.body.classList.add("arranging");
  if (desktop) {
    window.multiview.raiseView?.(slot.id);
    slot._arranging = true;
    pushLayoutSync();
  }
  const move = (ev) => {
    if (ev.pointerId !== pid) return;
    const dx = ev.clientX - startX;
    const dy = ev.clientY - startY;
    if (resize) {
      slot.rect.w = Math.max(280, Math.round(r0.w + dx));
      slot.rect.h = Math.max(178, Math.round(r0.h + dy));
    } else {
      slot.rect.x = Math.round(r0.x + dx);
      slot.rect.y = Math.round(r0.y + dy);
    }
    applyFreeRect(root, slot);
    updateFreeCanvasHeight();
    if (!resize) {
      zone = snapZoneFor(ev.clientX, ev.clientY);
      showSnapPreview(zone);
    }
    pushLayoutSync(); // 同期送信: ビューの再配置が同じフレームに乗る(追従の間なし)
  };
  const up = (ev) => {
    if (ev.pointerId !== pid) return;
    root.removeEventListener("pointermove", move);
    root.removeEventListener("pointerup", up);
    root.removeEventListener("pointercancel", up);
    root.classList.remove("arranging-slot");
    document.body.classList.remove("arranging");
    showSnapPreview(null);
    if (zone) {
      applySnap(slot, zone);
      applyFreeRect(root, slot);
      updateFreeCanvasHeight();
    }
    delete slot._arranging;
    saveSlots();
    if (desktop) pushLayoutSync(); // 他の窓のビューを戻す(スナップがあれば同フレームで反映)
  };
  root.addEventListener("pointermove", move);
  root.addEventListener("pointerup", up);
  root.addEventListener("pointercancel", up);
  e.preventDefault();
}

// ── ビュー配置(デスクトップ版)────────────────
// スロットの視聴領域(.slot-stage)の矩形を main へ送り、WebContentsView を配置させる。
// rect を 1 つも送らない(空配列)とビューが全て隠れる。監視パネルなど
// モーダルを前面に出したいときは hideViews=true で呼ぶ。

function addSlot() {
  const slot = { id: crypto.randomUUID() };
  ensureFreeRect(slot);
  slots.push(slot);
  saveSlots();
  grid.append(renderSlot(slot));
  emptyHint.hidden = true;
  grid.lastElementChild.querySelector(".slot-input").focus();
  return slot;
}

// ── 監視との連携(watch.js → ライブ自動オープン)──

window.addEventListener("multiview:open-live", (e) => {
  const source = e.detail?.source;
  // source には id が無い(watch.js からは種別と ID のみ届く)ためここで個別に検証する
  const valid = source && ((source.kind === "youtube" && /^[\w-]{11}$/.test(source.videoId ?? ""))
    || (source.kind === "twitch" && /^[A-Za-z0-9_]{3,25}$/.test(source.channel ?? "")));
  if (!valid) return;
  const slot = { id: crypto.randomUUID(), ...source, audio: { volume: 80, listen: false } };
  ensureFreeRect(slot);
  slots.push(slot);
  saveSlots();
  grid.append(renderSlot(slot));
  emptyHint.hidden = true;
  pushLayout();
});

// ── 列数 ─────────────────────────────────────

const segmented = document.getElementById("cols-segmented");

function setCols(n) {
  document.documentElement.style.setProperty("--cols", String(n));
  localStorage.setItem(LS_COLS, String(n));
  for (const btn of segmented.querySelectorAll(".segmented-item")) {
    btn.setAttribute("aria-checked", String(Number(btn.dataset.cols) === n));
  }
  // 列数が変わるとスロット矩形が動くため、ビューの再配置を必ず送る
  pushLayout();
}

segmented.addEventListener("click", (e) => {
  const btn = e.target.closest(".segmented-item");
  if (btn) setCols(Number(btn.dataset.cols));
});

// ── ツールバー ───────────────────────────────

document.getElementById("add-slot").addEventListener("click", addSlot);

// 次の空きプロファイルを別ウィンドウで開く(ウィンドウごとに窓構成が独立する)。
// デスクトップ版はメインプロセスが新規 BrowserWindow を作る
document.getElementById("new-window").addEventListener("click", () => {
  if (typeof window.multiview !== "undefined") {
    window.multiview.newWindow();
    return;
  }
  const used = new Set();
  for (let i = 0; i < localStorage.length; i++) {
    const m = localStorage.key(i)?.match(/^multiview\.([\w-]+)\.slots\.v2$/);
    if (m) used.add(m[1]);
  }
  let n = 2;
  while (used.has(String(n))) n++;
  window.open(`${location.pathname}?p=${n}`, "_blank", "width=1280,height=800");
});

voiceBtn.addEventListener("click", () => setVoiceBoost(!voiceBoost));

// ログイン窓(デスクトップ版のみ): YouTube/Twitch をブラウザ窓で開いてログインしてもらう。
// Cookie はアプリの session に保存され、ビュー(プレイヤー)に引き継がれる
const loginBtn = document.getElementById("login-btn");
loginBtn.addEventListener("click", async () => {
  // 2 択の簡易メニュー(ボタンを 2 秒だけ表示する方式)。HTML メニューが
  // 動画ビューの下に沈まないよう、開いている間はビューを隠す
  const close = () => {
    document.getElementById("login-menu")?.remove();
    endMenuOverlay();
  };
  if (document.getElementById("login-menu")) { close(); return; }
  const menu = document.createElement("div");
  menu.id = "login-menu";
  menu.className = "login-menu";
  menu.innerHTML = `
    <button class="btn btn-secondary" data-svc="youtube">YouTube</button>
    <button class="btn btn-secondary" data-svc="twitch">Twitch</button>`;
  beginMenuOverlay();
  loginBtn.after(menu);
  menu.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-svc]");
    if (btn) window.multiview.openLogin(btn.dataset.svc);
    close();
  });
  setTimeout(close, 6000);
});

if (PROFILE !== "default") {
  profileBadge.textContent = PROFILE;
  profileBadge.hidden = false;
}

// ── 起動 ─────────────────────────────────────

const savedCols = Number(localStorage.getItem(LS_COLS));
setCols(savedCols === 1 || savedCols === 2 || savedCols === 3 ? savedCols : 2);
renderAll();
// CSS でデスクトップ版ドラッグ中のプレースホルダーを出し分けるのに使う
document.documentElement.classList.toggle("desktop", desktop);
setFreeMode(localStorage.getItem(LS_FREE) === "1", true);

if (desktop) {
  // ビューのキャプチャ(音声出力の経路)を確立する。聞く窓の音は capture 経由で鳴る
  ensureMeters().catch(() => { });
  // ビューが新しく作られたらすぐキャプチャを張る(🔊押下から音が出るまでの遅延削減)
  window.multiview.onViewChanged?.(() => {
    ensureMeters().then(() => {
      syncOutputs();
      if (captionsOn) attachCaptionTaps(); // 新しい窓にも字幕タップを張る
    }).catch(() => { });
  });
  // 動画クリック等で main がビューを前面化したら HTML 側の重なりも揃える
  window.multiview.onViewRaised?.((slotId) => {
    const root = grid.querySelector(`.slot[data-id="${slotId}"]`);
    if (root) root.style.zIndex = String(++arrangeZ);
  });
  voiceBtn.hidden = false;
  voiceBtn.setAttribute("aria-pressed", String(voiceBoost));
  captionsBtn.hidden = false;
  if (captionsOn) setCaptions(true);
  loginBtn.hidden = false;
  document.getElementById("archive-btn").hidden = false;
  document.getElementById("sync-btn").hidden = false;
  initArchivePanel();
  initSyncPanel();
}

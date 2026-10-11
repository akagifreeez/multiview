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
    return raw.filter(isValidSlot).map(normalizeSlot);
  } catch {
    return [];
  }
}

function isValidSlot(s) {
  return s && typeof s.id === "string"
    && ((s.kind === "youtube" && typeof s.videoId === "string" && /^[\w-]{11}$/.test(s.videoId))
      || (s.kind === "twitch" && typeof s.channel === "string" && /^[A-Za-z0-9_]{3,25}$/.test(s.channel)));
}

function normalizeSlot(s) {
  const vol = s.audio?.volume;
  return {
    id: s.id,
    kind: s.kind,
    videoId: s.videoId,
    channel: s.channel,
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
  return slot.kind === "youtube"
    ? `YouTube · ${slot.videoId.slice(0, 8)}`
    : `Twitch · ${slot.channel}`;
}

// ── URL パース ───────────────────────────────

const YT_ID_RE = /^[\w-]{11}$/;
const YT_URL_RES = [
  /youtu\.be\/([\w-]{11})/,
  /youtube\.com\/(?:watch\?[^#]*v=|live\/|shorts\/|embed\/)([\w-]{11})/,
];
const TW_URL_RE = /twitch\.tv\/([A-Za-z0-9_]{3,25})/;

// 返り値: {kind:"youtube", videoId} | {kind:"twitch", channel} | null
function parseSource(text) {
  const s = String(text ?? "").trim();
  if (!s) return null;
  for (const re of YT_URL_RES) {
    const m = s.match(re);
    if (m) return { kind: "youtube", videoId: m[1] };
  }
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
  // Twitch は parent=ホスト名 が必須。file:// では動かない
  return `https://player.twitch.tv/?channel=${slot.channel}&parent=${location.hostname}&autoplay=true&muted=true`;
}

// ── 音声ミキサー ─────────────────────────────
// exclusive listen: 「聞く」を押した窓だけ音を出し、他の窓は自動でミュートする。

function playerCommand(slot, func, args) {
  // Web 版: iframe 内プレイヤーへ postMessage。デスクトップ版は player.html が中継を受ける
  if (desktop) {
    window.multiview.playerCommand(slot.id, func, args);
  } else {
    const iframe = iframeOf(slot.id);
    if (!iframe?.contentWindow) return;
    try {
      iframe.contentWindow.postMessage(JSON.stringify({ event: "command", func, args }), "*");
    } catch { /* iframe 未読込 */ }
  }
}

function applyAudio(slot, attempt = 0) {
  if (!slot.kind || !slot.audio) return;
  if (desktop) {
    // exclusive listen はビュー単位のミュート(main 側 setAudioMuted)で行う。
    // ミュート中の窓も再生は続く(音だけ無音)ため、自動切替の分析に音が流れ続ける。
    // 聞く窓は playVideo を明示して確実に再生を開始させる(YouTube/Twitch は
    // 音あり autoplay を自分で拒否するため)
    window.multiview.setListen(slot.audio.listen ? slot.id : null);
    if (slot.audio.listen) {
      if (slot.kind === "youtube") {
        playerCommand(slot, "unMute", []);
        playerCommand(slot, "playVideo", []);
        playerCommand(slot, "setVolume", [slot.audio.volume]);
      } else {
        playerCommand(slot, "unMute", []);
        playerCommand(slot, "unmute", []);
        playerCommand(slot, "play", []);
        playerCommand(slot, "playVideo", []);
        playerCommand(slot, "setVolume", [slot.audio.volume / 100]);
      }
    }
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

function setListen(targetSlot, on) {
  for (const s of slots) {
    if (!s.audio) continue;
    s.audio.listen = (s === targetSlot) && on;
    applyAudio(s);
    const root = grid.querySelector(`.slot[data-id="${s.id}"]`);
    if (root) root.classList.toggle("listening", s.audio.listen);
    const volInput = root?.querySelector(".slot-vol");
    if (volInput) volInput.value = String(s.audio.volume);
  }
  saveSlots();
  // 手動切替の直後は自動切替に上書きされないように猶予を置く
  if (desktop) tracker.cooldownUntil = Date.now() + 5000;
}

// ── 自動音声切替(デスクトップ版のみ)──────────────
// 各ビューの音声をキャプチャで無音のまま常時分析し、人声帯域(200Hz-4kHz)の
// エネルギーが最も高い窓へ exclusive listen を自動で移す。
// 誤切替防止のハステリシス: 候補が 2 秒継続したら切替、切替後 1.5 秒は動かさない。

const LS_AUTO = `multiview.${PROFILE}.autoListen`;
const autoBtn = document.getElementById("auto-listen");

let autoListen = false;
const tracker = { meters: new Map(), timer: null, cooldownUntil: 0 };
let audioCtx = null;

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
      const src = audioCtx.createMediaStreamSource(stream);
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 1024;
      analyser.smoothingTimeConstant = 0.5;
      src.connect(analyser); // destination には繋がない(スピーカーからは出ない)
      tracker.meters.set(id, {
        stream, src, analyser,
        buf: new Float32Array(analyser.frequencyBinCount),
        level: -160, since: 0,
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

function bandLevel(m) {
  m.analyser.getFloatFrequencyData(m.buf);
  const binHz = m.analyser.context.sampleRate / m.analyser.fftSize;
  const lo = Math.max(1, Math.floor(200 / binHz));
  const hi = Math.min(m.buf.length - 1, Math.ceil(4000 / binHz));
  let sum = 0, n = 0;
  for (let i = lo; i <= hi; i++) {
    const v = m.buf[i];
    if (v > -200) { sum += 10 ** (v / 10); n++; }
  }
  return n ? 10 * Math.log10(sum / n) : -160;
}

const AUTO_RANGE = 5;      // 最も静かな窓より5dB以上高い窓だけを候補にする(全員ほぼ同音量では動かさない)
const AUTO_GAP = 3;        // 1位と2位の差が3dB未満なら混同として扱う
const AUTO_HOLD = 1500;    // 候補の継続時間
const AUTO_COOLDOWN = 1500;
let lastLevelReport = 0;

function autoTick() {
  ensureMeters().catch(() => { });
  for (const [id, m] of tracker.meters) {
    const db = bandLevel(m);
    m.level = m.level === -160 ? db : m.level * 0.7 + db * 0.3;
    // レベルゲージ: -75dB→0%、-45dB→100%(実測した配信音の帯域に合わせた表示)
    const bar = grid.querySelector(`.slot[data-id="${id}"] .slot-meter > i`);
    if (bar) bar.style.width = Math.max(0, Math.min(100, (m.level + 75) / 30 * 100)) + "%";
    const meterEl = grid.querySelector(`.slot[data-id="${id}"] .slot-meter`);
    if (meterEl) meterEl.title = Math.round(m.level) + " dB"; // ホバーで数値を確認できる
  }
  // 分析レベルを main 側へ送る(/api/status で外部確認できるようになる)
  if (desktop && Date.now() - lastLevelReport > 500) {
    lastLevelReport = Date.now();
    const levels = {};
    for (const [id, m] of tracker.meters) levels[id] = Math.round(m.level * 10) / 10;
    window.multiview.reportLevels(levels);
  }
  if (!autoListen) return;
  const now = Date.now();
  if (now < tracker.cooldownUntil) return;
  const levelById = new Map([...tracker.meters].map(([id, m]) => [id, m.level]));
  const arr = slots
    .filter(s => s.kind && levelById.has(s.id))
    .map(s => ({ slot: s, level: levelById.get(s.id) }))
    .sort((a, b) => b.level - a.level);
  if (arr.length < 2) return; // 1窓なら自動切替の対象外
  // 相対判定: 窓間の差で「誰かが喋っている」を見る(固定閾値は配信の音量帯に依存するため使わない)
  const top = arr[0];
  const worst = arr[arr.length - 1];
  if (top.level - worst.level < AUTO_RANGE) return; // 全員ほぼ同じ=無音/話者がいない
  const second = arr[1]?.level ?? -160;
  if (top.level - second < AUTO_GAP) return;
  const current = slots.find(s => s.audio?.listen);
  if (current?.id === top.slot.id) { top.since = 0; return; }
  if (!top.since) top.since = now;
  if (now - top.since >= AUTO_HOLD) {
    top.since = 0;
    tracker.cooldownUntil = now + AUTO_COOLDOWN;
    setListen(top.slot, true);
    toast(`${slotLabel(top.slot)} の音に切り替えました`);
  }
}

function setAutoListen(on) {
  autoListen = on;
  localStorage.setItem(LS_AUTO, on ? "on" : "off");
  autoBtn.setAttribute("aria-pressed", String(on));
  grid.classList.toggle("auto", on);
  if (on) {
    ensureMeters().catch(() => { });
    toast("自動音声: 音が出ている窓に自動で切り替えます");
  } else {
    for (const bar of grid.querySelectorAll(".slot-meter > i")) bar.style.width = "0%";
  }
}

// デバッグ用: コンソール(__mvDebug())から各窓の分析レベル(dB)を確認する
window.__mvDebug = () => ({
  autoListen,
  audioCtxState: audioCtx?.state ?? "none",
  meters: [...tracker.meters].map(([id, m]) => ({
    id: id.slice(0, 8),
    level: Math.round(m.level * 10) / 10,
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

  volInput.addEventListener("input", () => {
    slot.audio.volume = Number(volInput.value);
    if (desktop) {
      // 聞いている窓のプレイヤー音量を動かす(ビューミュート中は送っても無意味)
      if (slot.audio.listen) {
        if (slot.kind === "youtube") playerCommand(slot, "setVolume", [slot.audio.volume]);
        else playerCommand(slot, "setVolume", [slot.audio.volume / 100]);
      }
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
    slots = slots.filter(s => s.id !== slot.id);
    saveSlots();
    root.remove();
    emptyHint.hidden = slots.length > 0;
    pushLayout();
  });

  return root;
}

// ── ビュー配置(デスクトップ版)────────────────
// スロットの視聴領域(.slot-stage)の矩形を main へ送り、WebContentsView を配置させる。

function pushLayoutData() {
  return slots
    .filter(s => s.kind && !s._edit)
    .map(s => {
      const root = grid.querySelector(`.slot[data-id="${s.id}"]`);
      const stage = root?.querySelector(".slot-stage");
      const r = stage?.getBoundingClientRect();
      if (!stage || !r || r.width < 2) return null;
      return {
        id: s.id,
        kind: s.kind,
        videoId: s.videoId,
        channel: s.channel,
        rect: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) },
      };
    })
    .filter(Boolean);
}

function pushLayout() {
  if (!desktop) return;
  // scroll/resize で連続発火するためスロットルする
  clearTimeout(pushLayout._t);
  pushLayout._t = setTimeout(() => {
    window.multiview.setSlots(pushLayoutData()).catch(e => console.error("multiview: setSlots failed", e));
  }, 100);
}

window.addEventListener("resize", () => pushLayout());
window.addEventListener("scroll", () => pushLayout(), { passive: true });

function addSlot() {
  const slot = { id: crypto.randomUUID() };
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

autoBtn.addEventListener("click", () => setAutoListen(!autoListen));

if (PROFILE !== "default") {
  profileBadge.textContent = PROFILE;
  profileBadge.hidden = false;
}

// ── 起動 ─────────────────────────────────────

const savedCols = Number(localStorage.getItem(LS_COLS));
setCols(savedCols === 1 || savedCols === 2 || savedCols === 3 ? savedCols : 2);
renderAll();

if (desktop) {
  autoBtn.hidden = false;
  if (localStorage.getItem(LS_AUTO) === "on") setAutoListen(true);
  // 音声出力と分析のインフラ(ビューのキャプチャ)は常時回す。
  // ビューは main 側で常に無音のため、聞く窓の音は capture 経由で鳴らす
  tracker.timer ??= setInterval(autoTick, 300);
}

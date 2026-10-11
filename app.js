// app.js — スロット管理・埋め込みURL組み立て・音量ミキサー・品質連動
// 状態は localStorage(プロファイル別)に保存し、再読み込みで復元する。
//
// 音量制御は各プレイヤーの公式 postMessage API を使う(実走確認済み):
//   YouTube: {"event":"command","func":"mute|unMute|setVolume","args":[…]}  音量 0-100
//            iframe の src に enablejsapi=1&origin=<親オリジン> が必要
//   Twitch:  同形式で setVolume(0-1) が有効。mute コマンドは音量 0 で代用する
//
// 監視(watch.js)からのライブ自動オープンは multiview:open-live イベントで受ける。

"use strict";

// ── プロファイル ─────────────────────────────
// ?p=name で名前空間を分ける。別ウィンドウで異なる ?p= を開けば独立した窓構成になる。

const PROFILE = (new URLSearchParams(location.search).get("p") ?? "default")
  .replace(/[^\w-]/g, "").slice(0, 20) || "default";

const LS_SLOTS = `multiview.${PROFILE}.slots.v2`;
const LS_COLS = `multiview.${PROFILE}.cols.v2`;

const grid = document.getElementById("grid");
const template = document.getElementById("slot-template");
const emptyHint = document.getElementById("empty-hint");
const profileBadge = document.getElementById("profile-badge");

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
    ...s,
    audio: {
      volume: Number.isFinite(vol) ? Math.min(100, Math.max(0, Math.round(vol))) : 80,
      listen: s.audio?.listen === true,
    },
  };
}

function saveSlots() {
  localStorage.setItem(LS_SLOTS, JSON.stringify(slots));
}

function iframeOf(slotId) {
  return grid.querySelector(`.slot[data-id="${slotId}"] iframe.slot-iframe`);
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

// ── 音量ミキサー ─────────────────────────────
// exclusive listen: 「聞く」を押した窓だけ音を出し、他の窓は自動でミュートする。

function playerCommand(slot, func, args) {
  const iframe = iframeOf(slot.id);
  if (!iframe?.contentWindow) return;
  try {
    iframe.contentWindow.postMessage(JSON.stringify({ event: "command", func, args }), "*");
  } catch { /* iframe 未読込 */ }
}

function applyAudio(slot, attempt = 0) {
  if (!slot.kind || !slot.audio) return;
  if (slot.kind === "youtube") {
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
  // iframe 読込直後はコマンドが握り潰されるため、複数回再送する
  if (attempt < 2) {
    setTimeout(() => applyAudio(slot, attempt + 1), attempt === 0 ? 2000 : 5000);
  }
}

function setListen(targetSlot, on) {
  for (const s of slots) {
    if (!s.audio) continue;
    s.audio.listen = (s === targetSlot) && on;
    applyAudio(s);
    const iframe = iframeOf(s.id);
    const root = grid.querySelector(`.slot[data-id="${s.id}"]`);
    if (root) root.classList.toggle("listening", s.audio.listen);
    if (iframe) {
      const volInput = root.querySelector(".slot-vol");
      if (volInput) volInput.value = String(s.audio.volume);
    }
  }
  saveSlots();
}

// ── Twitch 窓サイズ連動品質 ──────────────────
// 窓が小さいほど低品質を指定してメモリと帯域を削る。YouTube は品質 API が廃止済みのため対象外。

const TW_WIDTH_STEPS = [
  [420, "360p"],
  [680, "480p"],
  [1120, "720p"],
];

function targetQuality(width) {
  for (const [max, q] of TW_WIDTH_STEPS) {
    if (width < max) return q;
  }
  return "auto";
}

function wireQualitySync(slot, root) {
  if (slot.kind !== "twitch") return;
  let last = null;
  let timer = null;
  const apply = () => {
    timer = null;
    const q = targetQuality(root.clientWidth);
    if (q !== last) {
      last = q;
      playerCommand(slot, "setQuality", [q]);
    }
  };
  new ResizeObserver(() => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(apply, 1500);
  }).observe(root);
  // 読み込み直後にも一度送る
  setTimeout(apply, 3000);
}

// ── 描画 ─────────────────────────────────────

function renderAll() {
  grid.replaceChildren(...slots.map(renderSlot));
  emptyHint.hidden = slots.length > 0;
}

// 1 スロット分の DOM を作る。全再描画すると動画が巻き戻るため、
// 追加・変更時はこの関数の戻り値で該当要素だけ差し替える。
function renderSlot(slot) {
  const root = template.content.firstElementChild.cloneNode(true);
  root.dataset.id = slot.id;
  root.classList.toggle("listening", slot.audio?.listen === true);

  const player = root.querySelector(".slot-player");
  const form = root.querySelector(".slot-form");
  const input = root.querySelector(".slot-input");
  const error = root.querySelector(".slot-error");
  const iframe = root.querySelector(".slot-iframe");
  const volInput = root.querySelector(".slot-vol");
  const listenBtn = root.querySelector(".slot-listen");

  const showPlayer = () => {
    iframe.src = buildEmbedUrl(slot);
    player.hidden = false;
    form.hidden = true;
    if (slot.audio?.listen) applyAudio(slot);
    wireQualitySync(slot, root);
  };

  if (slot.kind) showPlayer();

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
  });

  input.addEventListener("input", () => { error.hidden = true; });

  listenBtn.addEventListener("click", () => {
    setListen(slot, !slot.audio.listen);
  });

  volInput.addEventListener("input", () => {
    slot.audio.volume = Number(volInput.value);
    if (slot.kind === "youtube") {
      playerCommand(slot, "setVolume", [slot.audio.volume]);
    } else if (slot.audio.listen) {
      playerCommand(slot, "setVolume", [slot.audio.volume / 100]);
    }
    clearTimeout(volInput._save);
    volInput._save = setTimeout(saveSlots, 400);
  });

  root.querySelector(".slot-reload").addEventListener("click", () => {
    if (!slot.kind) return;
    iframe.src = buildEmbedUrl(slot);
    setTimeout(() => { if (slot.audio?.listen) applyAudio(slot); }, 3000);
  });

  root.querySelector(".slot-edit").addEventListener("click", () => {
    player.hidden = true;
    form.hidden = false;
    iframe.src = "about:blank";
    input.focus();
  });

  root.querySelector(".slot-close").addEventListener("click", () => {
    slots = slots.filter(s => s.id !== slot.id);
    saveSlots();
    root.remove();
    emptyHint.hidden = slots.length > 0;
  });

  return root;
}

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
});

// ── 列数 ─────────────────────────────────────

const segmented = document.getElementById("cols-segmented");

function setCols(n) {
  document.documentElement.style.setProperty("--cols", String(n));
  localStorage.setItem(LS_COLS, String(n));
  for (const btn of segmented.querySelectorAll(".segmented-item")) {
    btn.setAttribute("aria-checked", String(Number(btn.dataset.cols) === n));
  }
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

if (PROFILE !== "default") {
  profileBadge.textContent = PROFILE;
  profileBadge.hidden = false;
}

// ── 起動 ─────────────────────────────────────

const savedCols = Number(localStorage.getItem(LS_COLS));
setCols(savedCols === 1 || savedCols === 2 || savedCols === 3 ? savedCols : 2);
renderAll();

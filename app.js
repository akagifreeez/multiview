// app.js — スロット管理と埋め込みURL組み立て
// 状態は localStorage に保存し、再読み込みで復元する。
// 音声は各プレイヤーのUIで操作(iframe 内はオリジン越えで制御できない)。
// そのため全窓をミュート付きで開き、聞きたい窓だけ各自解除する運用を既定にする。

"use strict";

const LS_SLOTS = "multiview.slots.v1";
const LS_COLS = "multiview.cols.v1";

const grid = document.getElementById("grid");
const template = document.getElementById("slot-template");
const emptyHint = document.getElementById("empty-hint");

// ── 状態 ─────────────────────────────────────

let slots = loadSlots();

function loadSlots() {
  try {
    const raw = JSON.parse(localStorage.getItem(LS_SLOTS) ?? "[]");
    if (!Array.isArray(raw)) return [];
    return raw.filter(s => s && typeof s.id === "string" && isValidSlot(s));
  } catch {
    return [];
  }
}

function isValidSlot(s) {
  return (s.kind === "youtube" && typeof s.videoId === "string" && /^[\w-]{11}$/.test(s.videoId))
    || (s.kind === "twitch" && typeof s.channel === "string" && /^[A-Za-z0-9_]{3,25}$/.test(s.channel));
}

function saveSlots() {
  localStorage.setItem(LS_SLOTS, JSON.stringify(slots));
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
    // mute=1 で開かないとブラウザの autoplay ポリシーに阻まれる
    return `https://www.youtube-nocookie.com/embed/${slot.videoId}?autoplay=1&mute=1&rel=0`;
  }
  // Twitch は parent=ホスト名 が必須。file:// では動かない
  return `https://player.twitch.tv/?channel=${slot.channel}&parent=${location.hostname}&autoplay=true&muted=true`;
}

// ── 描画 ─────────────────────────────────────

function renderAll() {
  grid.replaceChildren(...slots.map(renderSlot));
  emptyHint.hidden = slots.length > 0;
  document.body.classList.toggle("has-slots", slots.length > 0);
}

// 1 スロット分の DOM を作る。全再描画すると動画が巻き戻るため、
// 追加・変更時はこの関数の戻り値で該当要素だけ差し替える。
function renderSlot(slot) {
  const root = template.content.firstElementChild.cloneNode(true);
  root.dataset.id = slot.id;

  const player = root.querySelector(".slot-player");
  const form = root.querySelector(".slot-form");
  const input = root.querySelector(".slot-input");
  const error = root.querySelector(".slot-error");
  const iframe = root.querySelector(".slot-iframe");

  const showPlayer = () => {
    iframe.src = buildEmbedUrl(slot);
    player.hidden = false;
    form.hidden = true;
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
    Object.assign(slot, parsed);
    saveSlots();
    showPlayer();
  });

  input.addEventListener("input", () => { error.hidden = true; });

  root.querySelector(".slot-reload").addEventListener("click", () => {
    if (!slot.kind) return;
    iframe.src = buildEmbedUrl(slot);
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
}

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

// ── 起動 ─────────────────────────────────────

document.getElementById("add-slot").addEventListener("click", addSlot);

const savedCols = Number(localStorage.getItem(LS_COLS));
setCols(savedCols === 1 || savedCols === 2 || savedCols === 3 ? savedCols : 2);
renderAll();

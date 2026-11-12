// control.js — コントロール窓の renderer。状態は main の store(mv.onChanged で配信)
// を唯一の真実として描画するだけ。ローカルの編集は行わない。
"use strict";

const state = { data: null, view: "live" };

function sourceText(s) {
  if (s.kind === "youtube") return `youtube.com/watch?v=${s.videoId ?? ""}`;
  if (s.video) return `twitch.tv/videos/${s.video}`;
  return `twitch.tv/${s.channel ?? ""}`;
}

function toast(message) {
  const area = document.getElementById("toasts");
  const el = document.createElement("div");
  el.className = "toast";
  el.textContent = message;
  area.append(el);
  setTimeout(() => el.remove(), 4000);
}

/* ── 視聴中 ───────────────────────────────── */

function renderLive(root) {
  root.innerHTML = "";

  const addRow = document.createElement("div");
  addRow.className = "add-row";
  const input = document.createElement("input");
  input.placeholder = "YouTubeの動画URL / TwitchのチャンネルURL を貼り付け";
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") submit();
  });
  const btn = document.createElement("button");
  btn.className = "primary";
  btn.textContent = "追加";
  btn.addEventListener("click", submit);
  addRow.append(input, btn);
  root.append(addRow);

  async function submit() {
    const text = input.value.trim();
    if (!text) return;
    const res = await window.mv.addFromText(text);
    if (res?.error) toast(res.error);
    else input.value = "";
  }

  const slots = state.data?.slots ?? [];
  if (!slots.length) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.innerHTML = `<div class="headline">窓がありません</div><div>URL を貼り付けて追加すると、配信ごとに独立した窓で開きます。</div>`;
    root.append(empty);
    return;
  }

  const cards = document.createElement("div");
  cards.className = "cards";
  for (const s of slots) cards.append(slotCard(s));
  root.append(cards);
}

function slotCard(s) {
  const card = document.createElement("div");
  card.className = "card";

  const titleRow = document.createElement("div");
  titleRow.className = "title-row";
  const chip = document.createElement("span");
  chip.className = `chip ${s.kind}`;
  chip.textContent = s.kind === "youtube" ? "YouTube" : "Twitch";
  const label = document.createElement("span");
  label.className = "label";
  label.textContent = s.label || sourceText(s);
  titleRow.append(chip, label);
  card.append(titleRow);

  const source = document.createElement("div");
  source.className = "source";
  source.textContent = sourceText(s);
  card.append(source);

  const actions = document.createElement("div");
  actions.className = "actions";
  const addBtn = (text, fn, cls = "", toggled = false) => {
    const b = document.createElement("button");
    b.textContent = text;
    if (cls) b.className = cls;
    if (toggled) b.classList.add("toggled");
    b.addEventListener("click", fn);
    actions.append(b);
    return b;
  };
  addBtn("前面化", () => window.mv.focusSlot(s.id));
  const chatBtn = addBtn("💬", () => window.mv.toggleChat(s.id, !s.chat), "", s.chat);
  chatBtn.title = s.chat ? "チャットを閉じる" : "チャットを開く";
  addBtn("常に手前", () => window.mv.toggleAlwaysOnTop(s.id));
  addBtn("再読み込み", () => window.mv.reloadSlot(s.id));
  addBtn("閉じる", () => window.mv.closeSlot(s.id), "danger");
  card.append(actions);
  return card;
}

/* ── 設定 ───────────────────────────────── */

function renderSettings(root) {
  root.innerHTML = "";
  const rows = [
    { title: "配信開始時に自動で開く", desc: "監視中チャンネルの配信開始を窓として自動で開きます(Phase 4 で有効化)", key: "autoOpen", disabled: true },
    { title: "声強調", desc: "聞いている窓の声の帯域を強調します(Phase 2 で有効化)", key: "voiceBoost", disabled: true },
    { title: "字幕", desc: "ローカル whisper で文字起こしします(Phase 3 で有効化)", key: "captions", disabled: true },
  ];
  for (const r of rows) {
    const row = document.createElement("div");
    row.className = "setting-row";
    const left = document.createElement("div");
    left.innerHTML = `<div>${r.title}</div><div class="desc">${r.desc}</div>`;
    const toggle = document.createElement("input");
    toggle.type = "checkbox";
    toggle.checked = state.data?.prefs?.[r.key] === true;
    toggle.disabled = r.disabled;
    row.append(left, toggle);
    root.append(row);
  }
  const ver = document.createElement("p");
  ver.className = "hint";
  ver.textContent = "Multiview v2.0.0-alpha(作り直し版)";
  root.append(ver);
}

/* ── 立て替え ─────────────────────────────── */

const renderers = {
  live: renderLive,
  watch: placeholderView("監視", "監視中チャンネルのライブ状態と予定枠を表示します(Phase 4 で移植)。"),
  archive: placeholderView("アーカイブ", "監視中チャンネルの過去配信一覧を表示します(Phase 4 で移植)。"),
  sync: placeholderView("同期", "複数窓の再生位置を実時間で揃えます(Phase 4 で移植)。"),
  settings: renderSettings,
};

function placeholderView(title, desc) {
  return (root) => {
    root.innerHTML = "";
    const p = document.createElement("div");
    p.className = "placeholder";
    p.innerHTML = `<div style="font-weight:600;color:var(--label);margin-bottom:6px">${title}</div>${desc}`;
    root.append(p);
  };
}

function render() {
  document.querySelectorAll(".nav-item").forEach((el) => {
    el.classList.toggle("active", el.dataset.view === state.view);
  });
  const main = document.getElementById("main");
  main.innerHTML = "";
  const h = document.createElement("h1");
  h.textContent = document.querySelector(`.nav-item[data-view="${state.view}"]`)?.childNodes[0]?.textContent?.trim() ?? "";
  main.append(h);
  (renderers[state.view] ?? renderers.live)(main);
}

function init() {
  for (const el of document.querySelectorAll(".nav-item")) {
    el.addEventListener("click", () => {
      state.view = el.dataset.view;
      render();
    });
  }
  window.mv.onChanged((data) => {
    state.data = data;
    render();
  });
  window.mv.getState().then((data) => {
    state.data = data;
    render();
  });
}

init();

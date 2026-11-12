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

  // 音量ミキサー(スライダー=capture→GainNode の音量)+ 🔊(聞くトグル)。
  // 🔊はトグルで複数窓を同時に鳴らせる(v1 と同じセマンティクス)
  const mixerRow = document.createElement("div");
  mixerRow.className = "mixer-row";
  const listenBtn = document.createElement("button");
  listenBtn.className = `listen ${s.listen ? "toggled" : ""}`;
  listenBtn.textContent = "🔊";
  listenBtn.title = s.listen ? "ミュートにする" : "この窓を聞く";
  listenBtn.addEventListener("click", async () => {
    await window.mv.setListen(s.id, !s.listen);
    // YouTube はミュート状態だと再生を開始しないため kick を送る(v1 と同じ)
    if (!s.listen) {
      window.mv.playerCommand?.(s.id, "unMute", []);
      window.mv.playerCommand?.(s.id, "playVideo", []);
    }
  });
  const vol = document.createElement("input");
  vol.type = "range";
  vol.min = "0";
  vol.max = "100";
  vol.value = String(s.volume ?? 100);
  vol.setAttribute("aria-label", `音量(${s.label})`);
  vol.addEventListener("input", () => {
    window.mv.setVolume(s.id, Number(vol.value));
  });
  const volLabel = document.createElement("span");
  volLabel.className = "vol-label";
  volLabel.textContent = `${s.volume ?? 100}`;
  vol.addEventListener("input", () => {
    volLabel.textContent = vol.value;
  });
  mixerRow.append(listenBtn, vol, volLabel);
  card.append(mixerRow);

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

/* ── 字幕 ───────────────────────────────── */

let captionsAutoStarted = false;

async function toggleCaptions(on, opts = {}) {
  const cur = state.data?.prefs?.captions === true;
  if (on && cur && window.captionBus.active) return;
  await window.mv.setPref("captions", on);
  if (!on) {
    window.captionBus.setActive(false);
    if (!opts.silent) toast("字幕を停止しました");
    render();
    return;
  }
  if (!opts.silent) toast("字幕サーバーを準備しています…");
  // 重い初期化(モデルロード)を再生中の窓へ掛けないため、準備が整ってから
  // タップを繋ぐ(v1 の prewarm 教訓)
  const r = await window.mv.captionPrewarm();
  if (!r?.ok) {
    await window.mv.setPref("captions", false);
    captionsAutoStarted = false;
    toast("字幕サーバーの準備に失敗しました: " + (r?.error ?? "?"));
    render();
    return;
  }
  window.captionBus.setActive(true);
  if (!opts.silent) toast("字幕を開始しました(開いている全ての窓を文字起こしします)");
  render();
}

/* ── 設定 ───────────────────────────────── */

function renderSettings(root) {
  root.innerHTML = "";
  const rows = [
    { title: "配信開始時に自動で開く", desc: "監視中チャンネルの配信開始を窓として自動で開きます(Phase 4 で有効化)", key: "autoOpen", disabled: true },
    { title: "声強調", desc: "聞いている窓の声の帯域を強調します(200Hz以下カット/2.5kHz強調/8kHz以上カット)", key: "voiceBoost", disabled: false },
    { title: "字幕", desc: "ローカル whisper で開いている全窓を文字起こしします(推論は直列で遅延を 1 チャンク以下に保つ)", key: "captions", disabled: false },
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
    toggle.addEventListener("change", () => {
      if (r.disabled) return;
      if (r.key === "captions") toggleCaptions(toggle.checked);
      else {
        window.mv.setPref(r.key, toggle.checked);
        if (r.key === "voiceBoost") window.audioBus.setVoiceBoost(toggle.checked);
      }
    });
    row.append(left, toggle);
    root.append(row);
  }

  // 字幕サーバーの状態(2秒ごとに更新)
  const capRow = document.createElement("div");
  capRow.className = "setting-row";
  capRow.innerHTML = `<div><div>字幕サーバーの状態</div><div class="desc" id="caption-status">…</div></div>`;
  root.append(capRow);

  // ログイン(年齢制限・メンバー限定などの解除に使う。Cookie は embed と共有される)
  const loginRow = document.createElement("div");
  loginRow.className = "setting-row";
  loginRow.innerHTML = `<div><div>ログイン</div><div class="desc">embed プレイヤーと Cookie を共有します(パスワードの入力はこの窓で自分で行う)</div></div>`;
  const loginBtns = document.createElement("div");
  for (const site of ["youtube", "twitch"]) {
    const b = document.createElement("button");
    b.className = "primary";
    b.textContent = site === "youtube" ? "YouTube" : "Twitch";
    b.style.marginLeft = "8px";
    b.addEventListener("click", () => window.mv.openLogin(site));
    loginBtns.append(b);
  }
  loginRow.append(loginBtns);
  root.append(loginRow);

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
  // 音声: store 変更のたびに capture の確立と出力配線を合わせる。
  // 5秒ごとの ensure は capture 失敗の再試行と窓消失の掃除を受け持つ
  const audioSync = () => {
    const slots = state.data?.slots ?? [];
    window.audioBus
      .ensureMeters()
      .then(() => {
        window.audioBus.syncOutputs(slots, state.data?.prefs?.voiceBoost === true);
        window.captionBus?.sync();
      })
      .catch(() => {});
  };
  window.mv.onChanged((data) => {
    state.data = data;
    render();
    audioSync();
    if (state.data?.prefs?.captions) autoStartCaptions();
  });
  setInterval(audioSync, 5000);
  // 字幕サーバー状態の表示(設定画面を開いているときだけ更新が見える)
  setInterval(async () => {
    const el = document.getElementById("caption-status");
    if (!el || state.view !== "settings") return;
    try {
      const st = await window.mv.captionStatus();
      el.textContent = `サーバー: ${st.phase}${st.error ? `(${st.error})` : ""} / 待ち: ${st.queue} / 最終推論: ${st.lastLatencyMs ?? "-"}ms / 処理: ${st.transcribed} 捨て: ${st.dropped}`;
    } catch { }
  }, 2000);
  window.mv.onToast?.((message) => toast(message));
  window.mv.getState().then((data) => {
    state.data = data;
    render();
    audioSync();
    if (state.data?.prefs?.captions) autoStartCaptions();
  });
}

// prefs.captions が true の状態で起動したら通常経路で字幕を立てる(E2E/再起動共通)
async function autoStartCaptions() {
  if (captionsAutoStarted) return;
  captionsAutoStarted = true;
  await toggleCaptions(true, { silent: true });
}

init();

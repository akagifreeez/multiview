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
  const isOpen = s.open !== false;
  if (!isOpen) card.classList.add("closed");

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

  if (!isOpen) {
    // 窓を閉じた状態(カードだけ残っている)。開くで窓を復帰できる
    addBtn("開く", () => window.mv.openSlot(s.id));
    addBtn("削除", () => window.mv.deleteSlot(s.id), "danger");
    card.append(actions);
    return card;
  }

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

  addBtn("前面化", () => window.mv.focusSlot(s.id));
  const chatBtn = addBtn("💬", () => window.mv.toggleChat(s.id, !s.chat), "", s.chat);
  chatBtn.title = s.chat ? "チャットを閉じる" : "チャットを開く";
  addBtn("常に手前", () => window.mv.toggleAlwaysOnTop(s.id));
  addBtn("再読み込み", () => window.mv.reloadSlot(s.id));
  addBtn("閉じる", () => window.mv.closeSlot(s.id));
  addBtn("削除", () => window.mv.deleteSlot(s.id), "danger");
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

/* ── 監視 ───────────────────────────────── */

const watchState = { list: [], autoOpenTimer: null };

function watchDot(item) {
  const dot = document.createElement("span");
  dot.className = "dot" + (item.live === true ? " live" : item.upcoming ? " upcoming" : "");
  dot.title = item.live === true ? "配信中" : item.upcoming ? "配信予定" : "オフライン";
  return dot;
}

function watchOpenable(item) {
  return item.live === true || (item.upcoming && !!item.videoId);
}

function renderWatchList(items, root) {
  const listEl = root.querySelector(".watch-list");
  if (!listEl) return;
  listEl.replaceChildren();
  if (!items.length) {
    const empty = document.createElement("div");
    empty.className = "hint";
    empty.textContent = "監視チャンネルがありません。URL を追加してください。";
    listEl.append(empty);
    return;
  }
  for (const item of items) {
    const row = document.createElement("div");
    row.className = "list-row";

    const name = document.createElement("span");
    name.className = "list-name";
    const label = item.label ?? item.channel ?? "(?)";
    name.textContent = item.upcoming && item.startTs
      ? `${label} — 配信予定 ${new Date(item.startTs * 1000).toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}`
      : label;

    const open = document.createElement("button");
    open.textContent = "開く";
    open.disabled = !watchOpenable(item);
    if (item.upcoming && !item.live) open.title = "待機枠を開く(配信開始時に再生に切り替わります)";
    open.addEventListener("click", () => {
      if (!watchOpenable(item)) return;
      const source = item.kind === "youtube"
        ? { kind: "youtube", videoId: item.videoId, wait: item.upcoming === true && item.live !== true }
        : { kind: "twitch", channel: item.channel };
      window.mv.openSource({ label: item.label, source });
      toast(item.upcoming && !item.live ? `${item.label} の待機枠を開きました` : `${item.label} を開きました`);
    });

    const del = document.createElement("button");
    del.textContent = "削除";
    del.className = "danger";
    del.addEventListener("click", async () => {
      await window.mv.watchRemove(item.id);
      refreshWatch();
    });

    row.append(watchDot(item), name, open, del);
    listEl.append(row);

    // 複数の配信予定枠(待機枠)をサブ行として全件出す(v1 と同じ)
    for (const up of (item.upcomings ?? []).slice(0, 5)) {
      if (item.upcoming && item.videoId === up.videoId && item.startTs) continue;
      const sub = document.createElement("div");
      sub.className = "list-row sub";
      const subName = document.createElement("span");
      subName.className = "list-name";
      subName.textContent = `${item.label} — ${up.title || "配信予定"}${up.dateText ? ` (${up.dateText})` : ""}`;
      const subOpen = document.createElement("button");
      subOpen.textContent = "開く";
      subOpen.title = "待機枠を開く(配信開始時に再生に切り替わります)";
      subOpen.addEventListener("click", () => {
        if (item.kind !== "youtube" || !/^[\w-]{11}$/.test(up.videoId)) return;
        window.mv.openSource({ label: item.label, source: { kind: "youtube", videoId: up.videoId, wait: true } });
        toast(`${item.label} の待機枠を開きました`);
      });
      const subDot = watchDot({ upcoming: true });
      sub.append(subDot, subName, subOpen);
      listEl.append(sub);
    }
  }
}

async function refreshWatch() {
  try {
    const data = await window.mv.watchList();
    watchState.list = data.list ?? [];
    const paint = () => {
      if (state.view === "watch") renderWatchList(watchState.list, document.getElementById("main"));
    };
    paint(); // まずリストを出す(live状態の取得は重いので後から差し替える)
    try {
      const cache = await window.mv.liveCheck();
      const byId = new Map((cache.items ?? []).map((i) => [i.id, i]));
      watchState.list = watchState.list.map((w) => {
        const st = byId.get(w.id);
        return st ? { ...w, ...st } : w;
      });
      paint();
    } catch { }
  } catch { }
}

function renderWatch(root) {
  root.innerHTML = "";
  const note = document.createElement("p");
  note.className = "hint";
  note.textContent = "アプリが常駐して 60 秒間隔で監視します(窓を全部閉じても OS 通知を受け取れます)。";
  root.append(note);

  const autoRow = document.createElement("div");
  autoRow.className = "setting-row";
  autoRow.innerHTML = `<div><div>配信開始時に自動で開く</div><div class="desc">OFF のときは OS 通知で知らせます</div></div>`;
  const autoToggle = document.createElement("input");
  autoToggle.type = "checkbox";
  autoToggle.checked = state.data?.prefs?.autoOpen === true;
  autoToggle.addEventListener("change", () => window.mv.setPref("autoOpen", autoToggle.checked));
  autoRow.append(autoToggle);
  root.append(autoRow);

  const addRow = document.createElement("div");
  addRow.className = "add-row";
  const input = document.createElement("input");
  input.placeholder = "YouTubeのチャンネルURL(@handle) / TwitchのチャンネルURL";
  const err = document.createElement("div");
  err.className = "hint";
  err.style.color = "#ff3b30";
  err.hidden = true;
  const btn = document.createElement("button");
  btn.className = "primary";
  btn.textContent = "監視に追加";
  btn.addEventListener("click", async () => {
    err.hidden = true;
    if (!input.value.trim()) return;
    try {
      const r = await window.mv.watchAdd(input.value.trim());
      if (r?.error) {
        err.textContent = r.error;
        err.hidden = false;
        return;
      }
      input.value = "";
      refreshWatch();
    } catch {
      err.textContent = "追加に失敗しました。";
      err.hidden = false;
    }
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") btn.click();
  });
  addRow.append(input, btn);
  root.append(addRow, err);

  const listEl = document.createElement("div");
  listEl.className = "watch-list";
  root.append(listEl);
  renderWatchList(watchState.list, root);
  refreshWatch();

  // 表示中だけライブ状態を更新する(検知と自動オープンは main 側が常時行う)
  clearInterval(watchState.autoOpenTimer);
  watchState.autoOpenTimer = setInterval(() => {
    if (state.view === "watch") refreshWatch();
    else clearInterval(watchState.autoOpenTimer);
  }, 15000);
}

/* ── アーカイブ ───────────────────────────── */

async function openArchiveVideo(item, video) {
  // YouTube は実時間合わせの基準(配信開始時刻)も取っておく
  let syncStartTs;
  if (item.kind === "youtube") {
    try {
      syncStartTs = await window.mv.videoStartTs(video.videoId);
    } catch { }
  }
  const source = item.kind === "youtube"
    ? { kind: "youtube", videoId: video.videoId }
    : { kind: "twitch", video: video.videoId };
  const r = await window.mv.openSource({ label: `${item.label} ${video.title ?? ""}`.trim().slice(0, 60) || item.label, source, syncStartTs });
  if (r?.error) toast(r.error);
  else toast("開きました(同期パネルで実時間合わせができます)");
}

function renderArchive(root) {
  root.innerHTML = "";
  const note = document.createElement("p");
  note.className = "hint";
  note.textContent = "監視中チャンネルの過去配信。メンバー限定は除外して表示します。";
  root.append(note);
  const wrap = document.createElement("div");
  wrap.className = "archive-wrap";
  root.append(wrap);

  (async () => {
    const data = await window.mv.watchList();
    const channels = data.list ?? [];
    if (!channels.length) {
      wrap.innerHTML = `<div class="placeholder">監視中チャンネルがありません(監視タブで追加してください)。</div>`;
      return;
    }
    let expanded = 0;
    channels.forEach((item, idx) => {
      const section = document.createElement("div");
      section.className = "archive-section";
      const header = document.createElement("button");
      header.className = "archive-header";
      header.textContent = item.label ?? item.channel;
      const body = document.createElement("div");
      body.className = "archive-body";
      body.hidden = true;
      header.addEventListener("click", async () => {
        body.hidden = !body.hidden;
        if (!body.hidden && !body.dataset.loaded) {
          body.dataset.loaded = "1";
          body.textContent = "読み込み中…";
          try {
            const videos = await window.mv.archiveList(item);
            body.replaceChildren();
            if (!videos?.length) {
              body.textContent = "動画がありません。";
              return;
            }
            for (const v of videos) {
              const row = document.createElement("div");
              row.className = "list-row";
              const name = document.createElement("span");
              name.className = "list-name";
              name.textContent = v.duration ? `${v.title} (${v.duration})` : v.title;
              const open = document.createElement("button");
              open.textContent = "開く";
              open.addEventListener("click", () => openArchiveVideo(item, v));
              row.append(name, open);
              body.append(row);
            }
          } catch {
            body.textContent = "取得に失敗しました。もう一度開いてください。";
          }
        }
      });
      section.append(header, body);
      wrap.append(section);
      // 先頭のチャンネルだけ自動で開く(v1 と同じ)
      if (idx === 0) header.click();
      expanded++;
    });
  })();
}

/* ── 同期 ───────────────────────────────── */

const syncState = { timers: [], displayTimer: null };

function cancelSyncTimers() {
  for (const t of syncState.timers) clearTimeout(t);
  syncState.timers = [];
}

// 実時間合わせ: targetWall(エポック秒)に全 YouTube 窓がストリーム位置
// (targetWall - syncStartTs)へ揃うようにシーク/待機する
function applySyncToSlot(slot, targetWall, silent = false) {
  if (!slot.syncStartTs) return;
  const pos = targetWall - slot.syncStartTs;
  if (pos < 0) {
    // まだ開始していない: 開始時刻(syncStartTs)まで待って第1秒から再生。
    // setTimeout は約24.8日が上限なので上限に切り詰めて再待機する(v1 と同じ)
    const waitMs = (slot.syncStartTs - Date.now() / 1000) * 1000;
    if (waitMs <= 0) return;
    const fire = (remainMs) => {
      const delay = Math.min(remainMs, 2147483647);
      const t = setTimeout(() => {
        if (remainMs - delay > 0) return fire(remainMs - delay);
        window.mv.playerCommand(slot.id, "seekTo", [1]);
        window.mv.playerCommand(slot.id, "playVideo", []);
      }, delay);
      syncState.timers.push(t);
    };
    fire(waitMs);
  } else {
    window.mv.playerCommand(slot.id, "seekTo", [pos]);
    window.mv.playerCommand(slot.id, "playVideo", []);
  }
  if (!silent) toast(`${slot.label} を実時間 ${new Date(targetWall * 1000).toLocaleString("ja-JP")} に合わせました`);
}

function renderSync(root) {
  root.innerHTML = "";
  cancelSyncTimers();
  const ytSlots = (state.data?.slots ?? []).filter((s) => s.kind === "youtube");

  const note = document.createElement("p");
  note.className = "hint";
  note.textContent = "コラボ配信の各視点を実時間で揃えます(アーカイブから開いた窓が対象)。";
  root.append(note);

  const row = document.createElement("div");
  row.className = "add-row";
  const input = document.createElement("input");
  input.type = "datetime-local";
  input.step = "1";
  const apply = document.createElement("button");
  apply.className = "primary";
  apply.textContent = "実時間で合わせる";
  apply.addEventListener("click", () => {
    if (!input.value) return;
    const targetWall = Math.floor(new Date(input.value).getTime() / 1000);
    cancelSyncTimers();
    for (const s of ytSlots) applySyncToSlot(s, targetWall, true);
    toast(`${ytSlots.length} 窓を実時間 ${new Date(targetWall * 1000).toLocaleString("ja-JP")} に合わせました`);
  });
  row.append(input, apply);
  root.append(row);

  const tools = document.createElement("div");
  tools.className = "actions";
  const mk = (text, fn, cls = "") => {
    const b = document.createElement("button");
    b.textContent = text;
    if (cls) b.className = cls;
    b.addEventListener("click", fn);
    tools.append(b);
  };
  mk("再同期(ドリフト補正)", () => {
    const targetWall = Date.now() / 1000;
    cancelSyncTimers();
    for (const s of ytSlots) applySyncToSlot(s, targetWall, true);
    toast("全窓を再同期しました");
  });
  mk("全部再生", () => ytSlots.forEach((s) => window.mv.playerCommand(s.id, "playVideo", [])));
  mk("全部一時停止", () => ytSlots.forEach((s) => window.mv.playerCommand(s.id, "pauseVideo", [])));
  mk("−10秒", () => ytSlots.forEach((s) => shiftSync(s, -10)));
  mk("+10秒", () => ytSlots.forEach((s) => shiftSync(s, 10)));
  mk("−60秒", () => ytSlots.forEach((s) => shiftSync(s, -60)));
  mk("+60秒", () => ytSlots.forEach((s) => shiftSync(s, 60)));
  root.append(tools);

  const status = document.createElement("div");
  status.className = "sync-status";
  root.append(status);

  // 1秒ごとに再生位置を表示(表示中だけ)
  clearInterval(syncState.displayTimer);
  const draw = async () => {
    if (state.view !== "sync") {
      clearInterval(syncState.displayTimer);
      return;
    }
    for (const s of ytSlots) {
      let el = status.querySelector(`[data-id="${s.id}"]`);
      if (!el) {
        el = document.createElement("div");
        el.dataset.id = s.id;
        el.className = "hint";
        status.append(el);
      }
      const st = await window.mv.playerState(s.id);
      const base = st?.time != null ? `位置 ${Math.floor(st.time)}秒` : "位置 -";
      const anchor = s.syncStartTs ? `開始 ${new Date(s.syncStartTs * 1000).toLocaleString("ja-JP")}` : "開始時刻未取得";
      el.textContent = `${s.label}: ${base} / ${anchor} / ${st?.playing ? "再生中" : "停止中"}`;
    }
  };
  draw();
  syncState.displayTimer = setInterval(draw, 1000);
}

// ±N 秒のシフト(実時間基準を動かす)
function shiftSync(slot, deltaSec) {
  const st = window.mv.playerState(slot.id).then((s) => {
    if (s?.time == null) return;
    window.mv.playerCommand(slot.id, "seekTo", [Math.max(0, s.time + deltaSec)]);
    window.mv.playerCommand(slot.id, "playVideo", []);
  });
  void st;
}

/* ── 設定 ───────────────────────────────── */

function renderSettings(root) {
  root.innerHTML = "";
  const rows = [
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
  loginRow.innerHTML = `<div><div>ログイン</div><div class="desc" id="login-state">ログイン状態: 確認中…</div></div>`;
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
  // ログイン状態の表示(YouTube Cookie の有無を main に確認する)
  window.mv
    .loginState()
    .then((s) => {
      const el = document.getElementById("login-state");
      if (!el || s?.error) return;
      el.textContent = `ログイン状態: YouTube ${s.loggedIn ? "ログイン済み ✓" : "未ログイン(ライブ埋め込みが拒まれる可能性・ログイン推奨)"}`;
    })
    .catch(() => { });

  const ver = document.createElement("p");
  ver.className = "hint";
  ver.textContent = "Multiview v2.0.0-alpha(作り直し版)";
  root.append(ver);
}

/* ── 立て替え ─────────────────────────────── */

const renderers = {
  live: renderLive,
  watch: renderWatch,
  archive: renderArchive,
  sync: renderSync,
  settings: renderSettings,
};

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

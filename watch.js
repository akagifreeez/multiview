// watch.js — ライブ監視パネルと自動オープン
// Web 版: 監視 API は /api/watch・/api/live-check(サーバ側 60 秒キャッシュ)。
// デスクトップ版: 同じ役割を window.multiview の IPC(main プロセスの WatchManager)で行う。
// このページが 5 秒間隔で状態を取りに行き、キャッシュが古いときだけ実際のチェックが走る。
// 検知した配信は multiview:open-live イベントで app.js に渡す。

"use strict";

(() => {
  const PROFILE = (new URLSearchParams(location.search).get("p") ?? "default")
    .replace(/[^\w-]/g, "").slice(0, 20) || "default";
  const LS_AUTOOPEN = `multiview.${PROFILE}.autoOpen`;
  const desktop = typeof window.multiview !== "undefined";

  const backdrop = document.getElementById("watch-backdrop");
  const listEl = document.getElementById("watch-list");
  const form = document.getElementById("watch-form");
  const input = document.getElementById("watch-input");
  const errorEl = document.getElementById("watch-error");
  const autoOpenEl = document.getElementById("watch-autoopen");
  const noteEl = document.getElementById("watch-note");
  const toast = (message) => window.mvToast?.(message);

  // ライブ状態の前回値(id → live)。前回 false/null → 今 true になったら「開始」を検知
  const lastLive = new Map();

  // 初回スキャン(窓を開いた直後の1回目)の扱い。既にライブの配信を開くのは
  // 既定ウィンドウだけ(離席中に始まった配信を起動時に追いつくため)。
  // それ以外の窓や ⇥移動後の再読み込み(mvSkipFirstScan フラグ付き)では開かない
  // — 窓2を開くたび・移動のたびに監視対象が全部開いていた問題の対策
  let firstScan = true;
  let openOnFirstScan = false;

  autoOpenEl.checked = localStorage.getItem(LS_AUTOOPEN) !== "off";
  autoOpenEl.addEventListener("change", () => {
    localStorage.setItem(LS_AUTOOPEN, autoOpenEl.checked ? "on" : "off");
  });

  if (desktop) {
    noteEl.textContent = "アプリが常駐して 60 秒間隔で監視します(全ウィンドウを閉じても通知を受け取れます)。";
  }

  // デスクトップ版: 通知クリックでメインプロセスから届く配信開始を既存ハンドラへ橋渡し
  if (desktop) {
    window.multiview.onOpenLive((detail) => {
      window.dispatchEvent(new CustomEvent("multiview:open-live", { detail }));
    });
  }

  function sourceOf(item) {
    return item.kind === "youtube"
      ? { kind: "youtube", videoId: item.videoId, wait: item.upcoming === true && item.live !== true }
      : { kind: "twitch", channel: item.channel };
  }

  function alreadyOpen(item) {
    const s = sourceOf(item);
    // 全プロファイルのスロット一覧を確認する。localStorage は同一オリジンの
    // 全ウィンドウで共有されるため、自プロファイルしか見ないと他ウィンドウで
    // 視聴中の配信が既定窓の自動オープンで二重に開いてしまう
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!/^multiview\.[\w-]+\.slots\.v2$/.test(key ?? "")) continue;
      let arr;
      try { arr = JSON.parse(localStorage.getItem(key) ?? "[]"); } catch { continue; }
      if (!Array.isArray(arr)) continue;
      if (arr.some(x =>
        (s.kind === "youtube" && x.videoId === s.videoId)
        || (s.kind === "twitch" && x.channel === s.channel))) return true;
    }
    return false;
  }

  function renderList(items) {
    listEl.replaceChildren();
    if (!items.length) {
      const li = document.createElement("li");
      li.className = "watch-empty";
      li.textContent = "監視チャンネルがありません。URL を追加してください。";
      listEl.append(li);
      return;
    }
    for (const item of items) {
      const li = document.createElement("li");
      li.className = "watch-item";

      const dot = document.createElement("span");
      // ライブ=緑 / 配信予定=黄 / それ以外=グレー
      dot.className = "watch-dot" + (item.live === true ? " live" : item.upcoming ? " upcoming" : "");
      dot.title = item.live === true ? "配信中" : item.upcoming ? "配信予定" : "オフライン";

      const name = document.createElement("span");
      name.className = "watch-name";
      const label = item.label ?? item.channel ?? "(?)";
      name.textContent = item.upcoming && item.startTs
        ? `${label} — 配信予定 ${new Date(item.startTs * 1000).toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}`
        : label;

      const open = document.createElement("button");
      open.className = "btn btn-secondary btn-small";
      open.textContent = "開く";
      // ライブ中に加えて配信予定(待機枠)も開ける。待機枠の embed は開始時に
      // 自動で再生に切り替わる
      const openable = item.live === true || (item.upcoming && !!item.videoId);
      open.disabled = !openable;
      if (item.upcoming && !item.live) open.title = "待機枠を開く(配信開始時に再生に切り替わります)";
      open.addEventListener("click", () => {
        if (!openable || !isValid(item)) return;
        window.dispatchEvent(new CustomEvent("multiview:open-live", { detail: { source: sourceOf(item) } }));
        toast(item.upcoming && !item.live
          ? `${item.label} の待機枠を開きました`
          : `${item.label} を開きました`);
      });

      const del = document.createElement("button");
      del.className = "btn btn-danger btn-small";
      del.textContent = "削除";
      del.addEventListener("click", async () => {
        if (desktop) await window.multiview.watchRemove(item.id);
        else await fetch(`/api/watch?id=${encodeURIComponent(item.id)}`, { method: "DELETE" });
        await refresh();
      });

      li.append(dot, name, open, del);
      listEl.append(li);

      // 複数の配信予定枠(待機枠)があればサブ行として全件出す
      for (const up of (item.upcomings ?? []).slice(0, 5)) {
        if (item.upcoming && item.videoId === up.videoId && item.startTs) continue; // 主行と同じ枠は省く
        const sub = document.createElement("li");
        sub.className = "watch-item watch-item-sub";
        const subDot = document.createElement("span");
        subDot.className = "watch-dot upcoming";
        const subName = document.createElement("span");
        subName.className = "watch-name";
        subName.textContent = `${item.label} — ${up.title || "配信予定"}${up.dateText ? ` (${up.dateText})` : ""}`;
        const subOpen = document.createElement("button");
        subOpen.className = "btn btn-secondary btn-small";
        subOpen.textContent = "開く";
        subOpen.title = "待機枠を開く(配信開始時に再生に切り替わります)";
        subOpen.addEventListener("click", () => {
          if (item.kind !== "youtube" || !/^[\w-]{11}$/.test(up.videoId)) return;
          window.dispatchEvent(new CustomEvent("multiview:open-live", {
            detail: { source: { kind: "youtube", videoId: up.videoId, wait: true } },
          }));
          toast(`${item.label} の待機枠を開きました`);
        });
        sub.append(subDot, subName, subOpen);
        listEl.append(sub);
      }
    }
  }

  function isValid(item) {
    return item.kind === "youtube" ? /^[\w-]{11}$/.test(item.videoId ?? "") : /^[A-Za-z0-9_]{3,25}$/.test(item.channel ?? "");
  }

  async function refresh() {
    try {
      const data = desktop ? await window.multiview.watchList() : await (await fetch("/api/watch")).json();
      renderList(data.list ?? []);
    } catch {
      renderList([]);
    }
  }

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    errorEl.hidden = true;
    let data;
    try {
      data = desktop
        ? await window.multiview.watchAdd(input.value)
        : await (await fetch("/api/watch", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ url: input.value }),
          })).json();
    } catch {
      errorEl.textContent = "追加に失敗しました。";
      errorEl.hidden = false;
      return;
    }
    if (data.error) {
      errorEl.textContent = data.error;
      errorEl.hidden = false;
      return;
    }
    input.value = "";
    renderList(data.list ?? []);
  });

  // パネルの開閉でビュー(プレイヤー)の表示を切り替える(app.js の setViewsHidden)。
  // ビューは常に前面に重なるため、開いている間は隠さないとパネルが動画の下に潜る
  const setPanel = (open) => {
    backdrop.hidden = !open;
    window.multiviewSetViews?.(open);
    if (open) {
      refresh();
      input.focus();
    }
  };

  document.getElementById("open-watch").addEventListener("click", () => setPanel(true));
  document.getElementById("watch-close").addEventListener("click", () => setPanel(false));
  backdrop.addEventListener("click", (e) => { if (e.target === backdrop) setPanel(false); });
  window.addEventListener("keydown", (e) => { if (e.key === "Escape" && !backdrop.hidden) setPanel(false); });

  // ── ポーリング: ライブ開始の検知と自動オープン ──

  async function poll() {
    // 外部セット(set-slots)直後の猶予中は自動オープンしない(窓が増殖するのを防ぐ)
    const hold = Number(localStorage.getItem("multiview.externalHoldUntil") ?? 0);
    if (Date.now() < hold) return;
    let cache;
    try {
      cache = desktop ? await window.multiview.liveCheck() : await (await fetch("/api/live-check")).json();
    } catch {
      return;
    }
    if (!Array.isArray(cache.items)) return;
    if (firstScan) {
      openOnFirstScan = PROFILE === "default"
        && sessionStorage.getItem("mvSkipFirstScan") !== "1"
        && autoOpenEl.checked;
      sessionStorage.removeItem("mvSkipFirstScan");
      firstScan = false;
    }
    for (const item of cache.items) {
      const prev = lastLive.get(item.id);
      lastLive.set(item.id, item.live);
      // 開始の検知: 実際の遷移(false/null→true)か、既定ウィンドウ起動直後の
      // 初回スキャンでライブだった場合だけ。単なる初回観測では開かない
      const transition = item.live === true && prev !== undefined && prev !== true;
      const firstScanLive = openOnFirstScan && item.live === true && prev === undefined;
      if (!transition && !firstScanLive) continue;
      if (!isValid(item)) continue;
      if (alreadyOpen(item)) continue;
      toast(`${item.label} が配信開始`);
      if (autoOpenEl.checked) {
        window.dispatchEvent(new CustomEvent("multiview:open-live", { detail: { source: sourceOf(item) } }));
      }
    }
    // パネルが開いていればライブドットも更新
    if (!backdrop.hidden) renderList(cache.items);
  }

  setInterval(poll, 5000);
  poll();
})();

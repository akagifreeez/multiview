// watch.js — ライブ監視パネルと自動オープン
// 監視リストはサーバ側(/api/watch、data/watch.json)に保存され、全ウィンドウで共有される。
// このページが 5 秒間隔で /api/live-check を叩き、サーバ側キャッシュ(60 秒)が古いときだけ
// 実際のチェックが走る。検知した配信は multiview:open-live イベントで app.js に渡す。

"use strict";

(() => {
  const PROFILE = (new URLSearchParams(location.search).get("p") ?? "default")
    .replace(/[^\w-]/g, "").slice(0, 20) || "default";
  const LS_AUTOOPEN = `multiview.${PROFILE}.autoOpen`;

  const backdrop = document.getElementById("watch-backdrop");
  const listEl = document.getElementById("watch-list");
  const form = document.getElementById("watch-form");
  const input = document.getElementById("watch-input");
  const errorEl = document.getElementById("watch-error");
  const autoOpenEl = document.getElementById("watch-autoopen");
  const toastArea = document.getElementById("toast-area");

  // ライブ状態の前回値(id → live)。前回 false/null → 今 true になったら「開始」を検知
  const lastLive = new Map();

  autoOpenEl.checked = localStorage.getItem(LS_AUTOOPEN) !== "off";
  autoOpenEl.addEventListener("change", () => {
    localStorage.setItem(LS_AUTOOPEN, autoOpenEl.checked ? "on" : "off");
  });

  function toast(message) {
    const el = document.createElement("div");
    el.className = "toast";
    el.textContent = message;
    toastArea.append(el);
    setTimeout(() => el.classList.add("show"));
    setTimeout(() => {
      el.classList.remove("show");
      setTimeout(() => el.remove(), 300);
    }, 6000);
  }

  function sourceOf(item) {
    return item.kind === "youtube"
      ? { kind: "youtube", videoId: item.videoId }
      : { kind: "twitch", channel: item.channel };
  }

  function alreadyOpen(item) {
    const s = sourceOf(item);
    try {
      const slots = JSON.parse(localStorage.getItem(`multiview.${PROFILE}.slots.v2`) ?? "[]");
      return slots.some(x =>
        (s.kind === "youtube" && x.videoId === s.videoId)
        || (s.kind === "twitch" && x.channel === s.channel));
    } catch {
      return false;
    }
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
      dot.className = "watch-dot" + (item.live === true ? " live" : "");
      dot.title = item.live === true ? "配信中" : item.live === false ? "オフライン" : "状態不明";

      const name = document.createElement("span");
      name.className = "watch-name";
      name.textContent = item.label ?? item.channel ?? "(?)" + (item.kind === "twitch" ? "" : " (YouTube)");

      const open = document.createElement("button");
      open.className = "btn btn-secondary btn-small";
      open.textContent = "開く";
      open.disabled = item.live !== true;
      open.addEventListener("click", () => {
        if (item.live === true && isValid(item)) {
          window.dispatchEvent(new CustomEvent("multiview:open-live", { detail: { source: sourceOf(item) } }));
          toast(`${item.label} を開きました`);
        }
      });

      const del = document.createElement("button");
      del.className = "btn btn-danger btn-small";
      del.textContent = "削除";
      del.addEventListener("click", async () => {
        await fetch(`/api/watch?id=${encodeURIComponent(item.id)}`, { method: "DELETE" });
        await refresh();
      });

      li.append(dot, name, open, del);
      listEl.append(li);
    }
  }

  function isValid(item) {
    return item.kind === "youtube" ? /^[\w-]{11}$/.test(item.videoId ?? "") : /^[A-Za-z0-9_]{3,25}$/.test(item.channel ?? "");
  }

  async function refresh() {
    try {
      const res = await fetch("/api/watch");
      const data = await res.json();
      renderList(data.list ?? []);
    } catch {
      renderList([]);
    }
  }

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    errorEl.hidden = true;
    const res = await fetch("/api/watch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: input.value }),
    });
    const data = await res.json();
    if (!res.ok) {
      errorEl.textContent = data.error ?? "追加に失敗しました。";
      errorEl.hidden = false;
      return;
    }
    input.value = "";
    renderList(data.list ?? []);
  });

  document.getElementById("open-watch").addEventListener("click", () => {
    backdrop.hidden = false;
    refresh();
    input.focus();
  });
  document.getElementById("watch-close").addEventListener("click", () => { backdrop.hidden = true; });
  backdrop.addEventListener("click", (e) => { if (e.target === backdrop) backdrop.hidden = true; });
  window.addEventListener("keydown", (e) => { if (e.key === "Escape") backdrop.hidden = true; });

  // ── ポーリング: ライブ開始の検知と自動オープン ──

  async function poll() {
    let cache;
    try {
      const res = await fetch("/api/live-check");
      cache = await res.json();
    } catch {
      return;
    }
    if (!Array.isArray(cache.items)) return;
    for (const item of cache.items) {
      const prev = lastLive.get(item.id);
      lastLive.set(item.id, item.live);
      if (item.live !== true || prev === true) continue;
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

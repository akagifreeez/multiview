// windows.mjs — player 窓マネージャ。1スロット=1BrowserWindow。
// ドラッグ/リサイズ/スナップ/前面化は OS に委任。ここが持つのは
// 「作る/閉じる/矩形を覚える/復元時にクランプする」だけ。
// v1 の WebContentsView 位置同期(pushLayout/IPC/rAF/DIP換算)は存在しない。
import { BrowserWindow, Menu, screen, WebContentsView, shell } from "electron";
import path from "node:path";
import { clampRect } from "./store.mjs";

export function createWindowsManager({ appPort, root, store, log, armEmbedFallback }) {
  const open = new Map(); // slotId → BrowserWindow
  const chatViews = new Map(); // slotId → WebContentsView(チャット)
  const probes = new Map(); // probeId → BrowserWindow(字幕E2Eなど検証用の疑似窓)
  const saveTimers = new Map();
  let seq = 0; // カスケード配置用

  function workAreas() {
    return screen.getAllDisplays().map((d) => d.workArea);
  }

  function defaultBounds() {
    const wa = workAreas()[0] ?? { x: 0, y: 0, width: 1280, height: 800 };
    const n = seq++ % 8;
    return {
      x: wa.x + 48 + n * 32,
      y: wa.y + 48 + n * 32,
      width: Math.min(960, wa.width - 64),
      height: Math.min(540, wa.height - 64),
    };
  }

  // 検証用: 重ならないタイル配置にするデバッグフラグ(黒画面の切り分け)
  function debugTileBounds(n, wa) {
    const width = 620, height = 384;
    return {
      x: wa.x + 10 + (n % 4) * 430,
      y: wa.y + 20 + Math.floor(n / 4) * 400,
      width, height,
    };
  }

  function scheduleSaveRect(id) {
    clearTimeout(saveTimers.get(id));
    saveTimers.set(id, setTimeout(() => saveRect(id), 800));
  }

  async function saveRect(id) {
    const win = open.get(id);
    if (!win || win.isDestroyed() || win.isMinimized() || win.isMaximized()) return;
    const b = win.getBounds();
    await store.mutate((data) => {
      const s = data.slots.find((x) => x.id === id);
      if (s) s.rect = b;
    });
  }

  // 終了時/再読み込み前に全窓の最終矩形を保存する
  async function flushRects() {
    await Promise.allSettled([...open.keys()].map((id) => saveRect(id)));
  }

  function embedQuery(slot) {
    return new URLSearchParams({
      slot: slot.id,
      kind: slot.kind,
      v: slot.videoId ?? "",
      vod: slot.video ?? "",
      ch: slot.channel ?? "",
      chat: slot.chat ? "1" : "0",
      wait: slot.wait ? "1" : "0",
    });
  }

  function openSlot(slot) {
    const existing = open.get(slot.id);
    if (existing && !existing.isDestroyed()) {
      existing.show();
      return existing;
    }
    open.delete(slot.id);
    const tileDebug = process.argv.includes("--tile-debug");
    const bounds = slot.rect
      ? clampRect(slot.rect, workAreas())
      : tileDebug
        ? debugTileBounds(seq++ % 8, workAreas()[0] ?? { x: 0, y: 0, width: 1920, height: 1040 })
        : defaultBounds();
    const win = new BrowserWindow({
      ...bounds,
      minWidth: 320,
      minHeight: 200,
      show: false,
      title: slot.label || "Multiview",
      autoHideMenuBar: true,
      backgroundColor: "#000000",
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        preload: path.join(root, "electron", "player-preload.cjs"),
        // occluded 時も wait 投票と kick を止めない(v1 と同じ教訓)
        backgroundThrottling: false,
      },
    });
    // 音声は常に Electron 層で muted(スピーカー出力はコントロール窓の capture→GainNode 経由)。
    // 読み込み前後で二度掛けする(v1 と同じ)
    win.webContents.setAudioMuted(true);
    win.webContents.on("did-finish-load", () => win.webContents.setAudioMuted(true));
    // embed からのポップアップは開かせない
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    // 埋め込み不可が検知済みの YouTube 動画は watch ページを直接読む
    // (配信者側設定で埋め込みが無効なライブがある・エラー153実測)
    if (slot.embedBlocked && slot.kind === "youtube" && slot.videoId) {
      win.loadURL(`https://www.youtube.com/watch?v=${encodeURIComponent(slot.videoId)}`);
    } else {
      win.loadURL(`http://127.0.0.1:${appPort}/player/player.html?${embedQuery(slot)}`);
      // 埋め込み不可は间歇的に起きる(同じライブが再生できることもある実測)ため、
      // YouTube 窓を開くたびに死活監視をアームする(全経路が openSlot を通る)
      armEmbedFallback?.(slot);
    }
    win.on("resize", () => scheduleSaveRect(slot.id));
    win.on("move", () => scheduleSaveRect(slot.id));
    win.on("close", () => {
      if (win.mvClosing) return;
      win.mvClosing = true;
      saveRect(slot.id);
      // ユーザーの X 閉じ=窓を閉じるだけ。カード(スロット)は視聴中リストに残り、
      // 開くボタン/URL再入力で復帰できる(本人指示)。削除はカードの「削除」から
      store.mutate((data) => {
        const s = data.slots.find((x) => x.id === slot.id);
        if (s) s.open = false;
      });
    });
    win.on("closed", () => {
      open.delete(slot.id);
      clearTimeout(saveTimers.get(slot.id));
      disposeChatView(slot.id);
    });
    // ページ再読み込みでチャット要求がやり直しになる。古いビューを残すと
    // 旧矩形のまま居座るので破棄しておく(v1 と同じ教訓)
    win.webContents.on("did-start-navigation", (_e, _url, _isInPlace, isMainFrame) => {
      if (isMainFrame) disposeChatView(slot.id);
    });
    win.webContents.on("context-menu", () => showContextMenu(slot.id, win));
    open.set(slot.id, win);
    log?.(`player window opened: ${slot.label} (${slot.id.slice(0, 8)})`);
    return win;
  }

  function closeWindow(id) {
    const win = open.get(id);
    if (!win || win.isDestroyed()) {
      open.delete(id);
      return;
    }
    if (!win.mvClosing) {
      win.mvClosing = true;
      win.close();
    }
  }

  // 窓だけ閉じる(カードは残る)
  async function closeSlot(id) {
    await store.mutate((data) => {
      const s = data.slots.find((x) => x.id === id);
      if (s) s.open = false;
    });
    closeWindow(id);
  }

  // 閉じたカードの窓を出す。既に開いているなら前面化
  async function openSlotById(id) {
    const slot = store.data.slots.find((x) => x.id === id);
    if (!slot) return { error: "not found" };
    await store.mutate((data) => {
      const s = data.slots.find((x) => x.id === id);
      if (s) s.open = true;
    });
    focus(id);
    return { ok: true };
  }

  // カード自体を削除(窓も閉じる)
  async function deleteSlot(id) {
    await store.mutate((data) => {
      data.slots = data.slots.filter((s) => s.id !== id);
    });
    closeWindow(id);
  }

  // store の内容と開いている窓を一致させる(追加も削除もここを通る一本道)。
  // open=false のスロットは窓を持たない(X閉じでカードだけ残った状態)
  function reconcile() {
    const want = new Set(store.data.slots.filter((s) => s.open !== false).map((s) => s.id));
    for (const [id, win] of [...open]) {
      if (!want.has(id)) closeWindow(id);
    }
    for (const s of store.data.slots) {
      if (s.open !== false && !open.has(s.id)) openSlot(s);
    }
  }

  function chatAvailable(slot) {
    // YouTube は live_chat ポップアップ、Twitch は本家 popout。VOD にはチャットが無い(v1 と同じ)
    return slot.kind === "youtube" ? !!slot.videoId : !slot.video;
  }

  async function toggleChat(id, on) {
    await store.mutate((data) => {
      const s = data.slots.find((x) => x.id === id);
      if (s) s.chat = on;
    });
    const win = open.get(id);
    if (win && !win.isDestroyed()) win.webContents.send("mv:player-chat", on);
  }

  // ── チャット(WebContentsView 方式)──
  // Twitch popout は X-Frame-Options で iframe 不可(ERR_BLOCKED_BY_RESPONSE 実測)、
  // YouTube live_chat も provider 側の事情に振り回されないよう、両方を窓内の
  // 領域に重せる WebContentsView で統一する。位置はページが測って IPC で送る。
  // リサイズ時だけ動く静的な領域なので v1 の常時追従問題は発生しない。
  function chatUrlFor(slot) {
    return slot.kind === "youtube"
      ? `https://www.youtube.com/live_chat?is_popout=1&v=${encodeURIComponent(slot.videoId ?? "")}`
      : `https://www.twitch.tv/popout/${encodeURIComponent(slot.channel ?? "")}/chat?popout=`;
  }

  function setChatBounds(slotId, rect) {
    const win = open.get(slotId);
    if (!win || win.isDestroyed()) return;
    const slot = store.data.slots.find((s) => s.id === slotId);
    if (!slot || !slot.chat) return;
    if (!Number.isFinite(rect?.x) || !Number.isFinite(rect?.y) || !(rect.width > 0) || !(rect.height > 0)) return;
    let view = chatViews.get(slotId);
    if (!view) {
      view = new WebContentsView({
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
      });
      view.setBackgroundColor("#1e1e20");
      // チャット内のリンクは既定のブラウザで開く(アプリ内に窓を増やさない)
      view.webContents.setWindowOpenHandler(({ url }) => {
        shell.openExternal(url).catch(() => { });
        return { action: "deny" };
      });
      view.webContents.loadURL(chatUrlFor(slot));
      win.contentView.addChildView(view);
      chatViews.set(slotId, view);
      log?.(`chat view opened: ${slot.label} (${slotId.slice(0, 8)})`);
    }
    view.setBounds({ x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) });
  }

  function disposeChatView(slotId) {
    const view = chatViews.get(slotId);
    if (!view) return;
    chatViews.delete(slotId);
    const win = open.get(slotId);
    if (win && !win.isDestroyed()) win.contentView.removeChildView(view);
    if (!view.webContents.isDestroyed()) view.webContents.close();
  }

  function hideChat(slotId) {
    disposeChatView(slotId);
  }

  function focus(id) {
    const win = open.get(id);
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    }
  }

  function toggleAlwaysOnTop(id) {
    const win = open.get(id);
    if (win && !win.isDestroyed()) win.setAlwaysOnTop(!win.isAlwaysOnTop());
  }

  function reload(id) {
    const win = open.get(id);
    if (win && !win.isDestroyed()) win.webContents.reload();
  }

  // コントロール窓から送られてくるプレイヤー操作(音量など)を窓へ中継する
  function playerCommand(id, func, args) {
    const win = open.get(id);
    if (win && !win.isDestroyed()) win.webContents.send("mv:player-command", func, args ?? []);
  }

  // 同期パネル用: player.html が記録している再生状態(getState)を取りに行く
  function playerState(id) {
    const wc = webContentsFor(id);
    if (!wc) return Promise.resolve(null);
    return Promise.race([
      wc.executeJavaScript("window.getState ? window.getState() : null"),
      new Promise((r) => setTimeout(() => r(null), 1500)),
    ]).catch(() => null);
  }

  // コントロール窓 renderer からの capture 要求に player 窓の ID を貸す
  // (検証用プローブ窓があればそれも対象にする)
  function captureIds(requestWebContents) {
    const sources = [...open.entries(), ...probes.entries()];
    return sources
      .filter(([, win]) => !win.isDestroyed())
      .map(([id, win]) => ({ id, sourceId: win.webContents.getMediaSourceId(requestWebContents) }));
  }

  // 字幕の配信先など、slotId/probeId を window(webContents)へ解決する
  function webContentsFor(id) {
    const win = open.get(id) ?? probes.get(id);
    if (!win || win.isDestroyed()) return null;
    return win.webContents;
  }

  function registerProbe(id, win) {
    probes.set(id, win);
    win.on("closed", () => probes.delete(id));
    return win;
  }

  function setVolume(id, volume) {
    const v = Math.min(100, Math.max(0, Math.round(volume)));
    return store.mutate((data) => {
      const s = data.slots.find((x) => x.id === id);
      if (s) s.volume = v;
    });
  }

  function setListen(id, on) {
    return store.mutate((data) => {
      const s = data.slots.find((x) => x.id === id);
      if (s) s.listen = on === true;
    });
  }

  function showContextMenu(id, win) {
    const slot = store.data.slots.find((s) => s.id === id);
    if (!slot) return;
    const menu = Menu.buildFromTemplate([
      { label: "🔊 聞く", type: "checkbox", checked: slot.listen, click: () => setListen(id, !slot.listen) },
      {
        label: "音量",
        submenu: [0, 25, 50, 75, 100].map((v) => ({
          label: `${v}%`,
          type: "radio",
          checked: Math.abs(slot.volume - v) < 13,
          click: () => setVolume(id, v),
        })),
      },
      { label: "💬 チャット", type: "checkbox", checked: slot.chat, enabled: chatAvailable(slot), click: () => toggleChat(id, !slot.chat) },
      { type: "separator" },
      { label: "常に手前", type: "checkbox", checked: win.isAlwaysOnTop(), click: () => win.setAlwaysOnTop(!win.isAlwaysOnTop()) },
      { label: "再読み込み", click: () => reload(id) },
      { type: "separator" },
      {
        label: "閉じる",
        click: () =>
          store.mutate((data) => {
            data.slots = data.slots.filter((s) => s.id !== id);
          }),
      },
    ]);
    menu.popup({ window: win });
  }

  // 検証用: チャットビューの実在と読込状態のスナップショット
  function listChats() {
    return [...chatViews.entries()].map(([slotId, view]) => ({
      slotId: slotId.slice(0, 8),
      url: (view.webContents.getURL() || "").slice(0, 80),
      loaded: !view.webContents.isLoading(),
      bounds: view.getBounds(),
    }));
  }

  // 検証用(--shot-all)に player 窓の実参照を渡す
  function listWindows() {
    return [...open.entries()].map(([id, win]) => {
      const s = store.data.slots.find((x) => x.id === id);
      return { name: s?.label ?? id, win };
    });
  }

  // /api/status 用の現状スナップショット
  function status() {
    return {
      windows: store.data.slots.map((s) => {
        const win = open.get(s.id);
        return {
          id: s.id.slice(0, 8),
          label: s.label,
          kind: s.kind,
          open: !!win && !win.isDestroyed(),
          bounds: win && !win.isDestroyed() ? win.getBounds() : null,
        };
      }),
    };
  }

  return {
    openSlot,
    closeWindow,
    closeSlot,
    openSlotById,
    deleteSlot,
    reconcile,
    toggleChat,
    setChatBounds,
    hideChat,
    focus,
    toggleAlwaysOnTop,
    reload,
    playerCommand,
    playerState,
    flushRects,
    status,
    listWindows,
    listChats,
    registerProbe,
    webContentsFor,
    captureIds,
    setVolume,
    setListen,
    get openCount() {
      return open.size;
    },
  };
}

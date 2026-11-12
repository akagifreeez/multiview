// windows.mjs — player 窓マネージャ。1スロット=1BrowserWindow。
// ドラッグ/リサイズ/スナップ/前面化は OS に委任。ここが持つのは
// 「作る/閉じる/矩形を覚える/復元時にクランプする」だけ。
// v1 の WebContentsView 位置同期(pushLayout/IPC/rAF/DIP換算)は存在しない。
import { BrowserWindow, Menu, screen } from "electron";
import path from "node:path";
import { clampRect } from "./store.mjs";

export function createWindowsManager({ appPort, root, store, log }) {
  const open = new Map(); // slotId → BrowserWindow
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
    const bounds = slot.rect ? clampRect(slot.rect, workAreas()) : defaultBounds();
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
    win.loadURL(`http://127.0.0.1:${appPort}/player/player.html?${embedQuery(slot)}`);
    win.on("resize", () => scheduleSaveRect(slot.id));
    win.on("move", () => scheduleSaveRect(slot.id));
    win.on("close", () => {
      if (win.mvClosing) return;
      win.mvClosing = true; // ユーザーの X 閉じ=スロット削除(v1 と同じセマンティクス)
      saveRect(slot.id);
      store.mutate((data) => {
        data.slots = data.slots.filter((s) => s.id !== slot.id);
      });
    });
    win.on("closed", () => {
      open.delete(slot.id);
      clearTimeout(saveTimers.get(slot.id));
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

  // store の内容と開いている窓を一致させる(追加も削除もここを通る一本道)
  function reconcile() {
    const want = new Set(store.data.slots.map((s) => s.id));
    for (const [id, win] of [...open]) {
      if (!want.has(id)) closeWindow(id);
    }
    for (const s of store.data.slots) {
      if (!open.has(s.id)) openSlot(s);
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

  function showContextMenu(id, win) {
    const slot = store.data.slots.find((s) => s.id === id);
    if (!slot) return;
    const menu = Menu.buildFromTemplate([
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
    reconcile,
    toggleChat,
    focus,
    toggleAlwaysOnTop,
    reload,
    playerCommand,
    flushRects,
    status,
    listWindows,
    get openCount() {
      return open.size;
    },
  };
}

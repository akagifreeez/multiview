// multiview v2 — メインプロセス。ライフサイクル/ストア/窓管理/IPC。
// 状態の単一の真実は Store(userData/state.json)。renderer は localStorage を持たない。
import { app, BrowserWindow, ipcMain } from "electron";
import path from "node:path";
import fs from "node:fs/promises";
import { startServer } from "../server.mjs";
import { Store, normalizeSlot } from "./store.mjs";
import { createWindowsManager } from "./windows.mjs";
import { parseSource } from "../shared/parse-source.mjs";

const APP_PORT = Number(process.env.MULTIVIEW_PORT) || 8813;
// テスト用ポートでは userData を隔離する(本体のキャッシュ/状態を奪い合わない)
if (APP_PORT !== 8813) {
  app.setPath("userData", path.join(app.getPath("userData"), "test-" + APP_PORT));
}
const DEBUG = process.env.MULTIVIEW_LOG === "1";
const log = (...a) => {
  if (DEBUG) console.log("multiview:", ...a);
};

let controlWin = null;
let store = null;
let wm = null;

function createControlWindow() {
  controlWin = new BrowserWindow({
    width: 980,
    height: 640,
    minWidth: 760,
    minHeight: 520,
    title: "Multiview",
    autoHideMenuBar: true,
    backgroundColor: "#1e1e20",
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(import.meta.dirname, "preload.cjs"),
    },
  });
  controlWin.loadURL(`http://127.0.0.1:${APP_PORT}/control/index.html`);
  controlWin.on("closed", () => {
    controlWin = null;
  });
  return controlWin;
}

function registerIpc() {
  ipcMain.handle("mv:get-state", () => store.data);

  ipcMain.handle("mv:slots:add-from-text", (_e, text) => {
    const src = parseSource(text);
    if (!src) return { error: "URL を解釈できませんでした(YouTubeの動画URL / TwitchのチャンネルURL)" };
    const label =
      src.kind === "twitch" ? (src.channel ? `@${src.channel}` : `Twitch VOD ${src.video}`) : `YouTube ${src.videoId}`;
    const slot = normalizeSlot({ ...src, label });
    // 同一ソースの二重追加は弾く(窓が2つ増えるだけの事故防止)
    const dup = store.data.slots.find(
      (s) =>
        (src.kind === "youtube" && s.kind === "youtube" && s.videoId === src.videoId) ||
        (src.kind === "twitch" && s.kind === "twitch" && s.video === src.video) ||
        (src.kind === "twitch" && s.kind === "twitch" && s.channel === src.channel)
    );
    if (dup) return { error: "すでに追加されています", id: dup.id };
    store.mutate((data) => data.slots.push(slot)); // reconcile が窓を開ける
    return { ok: true, id: slot.id };
  });

  ipcMain.handle("mv:slots:close", (_e, id) =>
    store.mutate((data) => {
      data.slots = data.slots.filter((s) => s.id !== id);
    })
  );
  ipcMain.handle("mv:slots:toggle-chat", (_e, id, on) => wm.toggleChat(id, on === true));
  ipcMain.handle("mv:slots:focus", (_e, id) => wm.focus(id));
  ipcMain.handle("mv:slots:always-on-top", (_e, id) => wm.toggleAlwaysOnTop(id));
  ipcMain.handle("mv:slots:reload", (_e, id) => wm.reload(id));
  ipcMain.handle("mv:player-command", (_e, id, func, args) => wm.playerCommand(id, func, args));
}

// --demo=youtube:<ID>,twitch:<channel>,twitchvod:<id> — 検証用のスロット投入
async function handleDemoArgs() {
  const arg = process.argv.find((a) => a.startsWith("--demo="));
  if (!arg) return;
  const items = arg.slice("--demo=".length).split(",").filter(Boolean);
  for (const item of items) {
    const [kind, ...rest] = item.split(":");
    const value = rest.join(":");
    const src =
      kind === "youtube"
        ? { kind: "youtube", videoId: value }
        : kind === "twitchvod"
          ? { kind: "twitch", video: value, channel: null }
          : { kind: "twitch", channel: value.toLowerCase(), video: null };
    const label =
      src.kind === "twitch" ? (src.channel ? `@${src.channel}` : `Twitch VOD ${src.video}`) : `YouTube ${src.videoId}`;
    await store.mutate((data) => {
      if (data.slots.some((s) => s.label === label)) return;
      data.slots.push(normalizeSlot({ ...src, label }));
    });
  }
}

// --shot-all=<dir> — 全窓のスクリーンショットを撮って終了する(検証用)
function setupShotAll() {
  const arg = process.argv.find((a) => a.startsWith("--shot-all="));
  if (!arg) return;
  const dir = arg.slice("--shot-all=".length);
  setTimeout(async () => {
    const wins = [{ name: "control", win: controlWin }, ...wm.listWindows()];
    for (const { name, win } of wins) {
      if (!win || win.isDestroyed()) continue;
      try {
        const img = await win.webContents.capturePage();
        const safe = String(name).replace(/[\\/:*?"<>|\s]+/g, "_").slice(0, 40) || "win";
        await fs.writeFile(path.join(dir, `${safe}.png`), img.toPNG());
        console.log(`SHOT ${safe} ok`);
      } catch (e) {
        console.log(`SHOT ${name} err: ${e?.message ?? e}`);
      }
    }
    console.log("STATUS " + JSON.stringify(wm.status()));
    app.exit(0);
  }, 12000);
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (controlWin && !controlWin.isDestroyed()) {
      if (controlWin.isMinimized()) controlWin.restore();
      controlWin.focus();
    } else {
      createControlWindow();
    }
  });

  app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");

  app.whenReady().then(async () => {
    try {
      await startServer(APP_PORT, {
        status: () => ({ desktop: wm?.status() ?? { windows: [] } }),
      });
    } catch (e) {
      console.error(`ポート ${APP_PORT} が使用中のため起動できません。`, e?.message ?? "");
      app.exit(1);
      return;
    }

    store = new Store(path.join(app.getPath("userData"), "state.json"));
    await store.load();
    registerIpc();
    wm = createWindowsManager({ appPort: APP_PORT, root: path.dirname(import.meta.dirname), store, log });

    // store 変更の一本道: 窓の一致 + コントロール窓への配信
    store.subscribe(() => {
      wm.reconcile();
      if (controlWin && !controlWin.isDestroyed()) controlWin.webContents.send("mv:store-changed", store.data);
    });

    await handleDemoArgs();
    createControlWindow();
    wm.reconcile(); // 永続済みスロットを窓として復元
    setupShotAll();

    app.on("before-quit", () => {
      wm.flushRects().catch(() => {});
    });
  });

  // Phase 1 では全部の窓が閉じたら終了(トレイ常駐は Phase 2 で入れる)
  app.on("window-all-closed", () => app.quit());
}

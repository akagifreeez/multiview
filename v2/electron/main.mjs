// multiview v2 — Phase 0 スパイク: 別BrowserWindowのwebContentsを
// コントロール窓(renderer)から tab-capture できるかの実走検証。
// v1 の実証済みパターン(ビューを Electron 層で muted に保ち、capture した音だけを
// GainNode/EQ 経由で出す)は「ビュー=同一窓内」で確認済み。v2 は窓が BrowserWindow に
// 分かれるため、getMediaSourceId → getUserMedia の組が窓をまたいでも成立するかを
// ここで確定させてからアーキテクチャを固定する。
// 合格条件: 発音中の各 player 窓(Electron 層で muted)の peak dB が -50dB 超で観測。
import { app, BrowserWindow, ipcMain } from "electron";
import path from "node:path";
import { startServer } from "../server.mjs";

const APP_PORT = Number(process.env.MULTIVIEW_PORT) || 8813;
if (APP_PORT !== 8813) {
  app.setPath("userData", path.join(app.getPath("userData"), "test-" + APP_PORT));
}

const playerWins = new Map(); // spike id → BrowserWindow
let finished = false;

function createPlayerWindow(id, query) {
  const win = new BrowserWindow({
    width: 480,
    height: 300,
    x: 60,
    y: 80,
    show: true,
    title: `spike-player-${id}`,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      // occluded 時の oscillator 停止を避ける(本番の player 窓と同じ設定)
      backgroundThrottling: false,
    },
  });
  win.webContents.setAudioMuted(true); // ページ読み込み前後で二度掛けする(v1 と同じ)
  win.webContents.on("did-finish-load", () => win.webContents.setAudioMuted(true));
  win.loadURL(`http://127.0.0.1:${APP_PORT}/player/tone.html?${query}`);
  playerWins.set(id, win);
  return win;
}

function createControlWindow() {
  const win = new BrowserWindow({
    width: 560,
    height: 360,
    x: 620,
    y: 120,
    show: true,
    title: "spike-control",
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(import.meta.dirname, "preload.cjs"),
    },
  });
  win.loadURL(`http://127.0.0.1:${APP_PORT}/control/spike.html`);
  return win;
}

// capture ID は要求元 renderer 限定・10秒有効。要求したら即 getUserMedia する(v1 と同じ運用)
ipcMain.handle("spike:capture-ids", (event) =>
  [...playerWins.entries()].map(([id, win]) => ({
    id,
    sourceId: win.webContents.getMediaSourceId(event.sender),
  }))
);

function spikeDone(results) {
  if (finished) return;
  finished = true;
  console.log("SPIKE_RESULT " + JSON.stringify(results));
  const values = Object.values(results);
  const ok = values.length === playerWins.size && values.every((db) => db > -50);
  console.log(ok ? "SPIKE_PASS" : "SPIKE_FAIL");
  app.exit(ok ? 0 : 1);
}

ipcMain.handle("spike:done", (_e, results) => spikeDone(results ?? {}));

app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");

app.whenReady().then(async () => {
  try {
    await startServer(APP_PORT);
  } catch (e) {
    console.error("server start failed:", e.message);
    app.exit(1);
    return;
  }
  // 先に発音側を立て、音が流れ始めてから計測側を開く
  createPlayerWindow("A", "id=A&freq=440");
  createPlayerWindow("B", "id=B&freq=554");
  setTimeout(() => createControlWindow(), 1500);
  // 安全網: 計測が戻らなければ失敗扱いで終了
  setTimeout(() => spikeDone({}), 25000);
});

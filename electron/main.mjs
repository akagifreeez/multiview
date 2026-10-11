// electron/main.mjs — Multiview デスクトップ版のメインプロセス
//
// 役割:
//   1. adblock — session.webRequest で広告ドメインをブロックし、YouTube の videoplayback
//      リクエストから ctier パラメータを除去(広告セグメントのスキップ。ベストエフォート)
//   2. ウィンドウ管理 — 1 ウィンドウ = 1 プロファイル(?p=n)。+ウィンドウは新規 BrowserWindow
//   3. 常駐監視 — ウィンドウが全て閉じてもトレイに常駐し 60 秒間隔でライブをチェック。
//      配信開始を OS 通知し、通知クリックで窓を開いてその配信を再生する
//   4. IPC — watch.js の /api/* を ipcRenderer 経由に差し替えるための橋
//
// 起動: npx electron electron/main.mjs
// デバッグ: --shot=path.png を付けると最初の窓のスクリーンショットを保存して終了する

import { app, BrowserWindow, ipcMain, session, Tray, Menu, nativeImage, Notification } from "electron";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { WatchManager } from "../scripts/watch-core.mjs";
import { startServer } from "../scripts/serve.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WATCH_FILE = path.join(ROOT, "data", "watch.json");
const APP_PORT = 8813; // 固定(localStorage の永続先 origin がポートに依存するため)

const argv = process.argv.slice(2);
const shotArg = argv.find(a => a.startsWith("--shot="));
const probeArg = argv.includes("--probe");

// ── adblock ──────────────────────────────────

// 生成広告・計測ドメイン。YouTube 本体(googlevideo.com)と同じ CDN から配られる広告は
// ドメインでは区別できないため、下の videoplayback リライトで対応する。
const AD_URL_RE = new RegExp([
  "doubleclick\\.net",
  "googlesyndication\\.com",
  "googleadservices\\.com",
  "adservice\\.google\\.",
  "google-analytics\\.com",
  "googletagmanager\\.com",
  "2mdn\\.net",
  "/pagead/",
  "pubads\\.g\\.doubleclick",
  "securepubads",
  "twitchads",
].join("|"), "i");

let blockedCount = 0;

function installAdblock(ses) {
  ses.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*"] }, (details, callback) => {
    const url = details.url;
    if (AD_URL_RE.test(url)) {
      blockedCount++;
      callback({ cancel: true });
      return;
    }
    // YouTube の広告セグメントスキップ: videoplayback から ctier を落としてリダイレクト
    if (url.includes("googlevideo.com/videoplayback") && url.includes("ctier=")) {
      const u = new URL(url);
      u.searchParams.delete("ctier");
      callback({ redirectURL: u.toString() });
      return;
    }
    callback({});
  });
}

// ── ウィンドウ管理 ───────────────────────────

let tray = null;
const watch = new WatchManager(WATCH_FILE, crypto);
const usedProfiles = new Set();
const wins = new Map(); // profile -> BrowserWindow

function nextProfile() {
  let n = 2;
  while (usedProfiles.has(String(n))) n++;
  return String(n);
}

function windowIcon() {
  // 16x16 の塗りアイコンをその場で生成する(zlib の手書き PNG エンコード)
  const W = 16, H = 16;
  const raw = Buffer.alloc(H * (1 + W * 3));
  for (let y = 0; y < H; y++) {
    const row = y * (1 + W * 3);
    raw[row] = 0;
    for (let x = 0; x < W; x++) {
      const i = row + 1 + x * 3;
      const corner = (x < 2 && y < 2) || (x >= W - 2 && y < 2) || (x < 2 && y >= H - 2) || (x >= W - 2 && y >= H - 2);
      if (corner) { raw[i] = raw[i + 1] = raw[i + 2] = 0; }
      else { raw[i] = 0x0a; raw[i + 1] = 0x84; raw[i + 2] = 0xff; }
    }
  }
  const crcTable = [];
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0);
  ihdr.writeUInt32BE(H, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return nativeImage.createFromBuffer(Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]));
}

function createWindow(profile = "default") {
  const existing = wins.get(profile);
  if (existing) {
    existing.focus();
    return existing;
  }
  usedProfiles.add(profile);
  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    title: profile === "default" ? "Multiview" : `Multiview — ${profile}`,
    autoHideMenuBar: true,
    backgroundColor: "#1e1e20",
    icon: windowIcon(),
    webPreferences: {
      preload: path.join(ROOT, "electron", "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  wins.set(profile, win);

  // ウィンドウ内からの window.open も同一プロファイルの新窓として扱う
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith(`http://127.0.0.1:${APP_PORT}`) || url.startsWith("about:blank")) {
      return { action: "deny" };
    }
    return { action: "allow", overrideBrowserWindowOptions: { autoHideMenuBar: true } };
  });

  win.on("closed", () => {
    wins.delete(profile);
    usedProfiles.delete(profile);
  });

  // file:// で読むと YouTube embed の origin が無効になりエラー 153 になるため、
  // 内蔵サーバ経由で読む(ポート固定 = localStorage の origin が不変)
  const query = profile === "default" ? "" : `?p=${encodeURIComponent(profile)}`;
  win.loadURL(`http://127.0.0.1:${APP_PORT}/${query}`);
  return win;
}

function openLiveInWindow(win, source) {
  // ロード完了を待って renderer に open-live を流す(app.js の既存ハンドラが処理する)
  const send = () => win.webContents.send("mv:open-live", { source });
  if (win.webContents.isLoading()) {
    win.webContents.once("did-finish-load", () => setTimeout(send, 400));
  } else {
    send();
  }
}

// ── 常駐監視 + 通知 ──────────────────────────

const lastLive = new Map(); // watch id -> boolean

async function monitorOnce() {
  let cache;
  try {
    cache = await watch.check();
  } catch {
    return;
  }
  for (const item of cache.items ?? []) {
    const prev = lastLive.get(item.id);
    lastLive.set(item.id, item.live);
    if (item.live !== true || prev === true) continue;
    const valid = item.kind === "youtube" ? /^[\w-]{11}$/.test(item.videoId ?? "") : /^[A-Za-z0-9_]{3,25}$/.test(item.channel ?? "");
    if (!valid) continue;
    const source = item.kind === "youtube"
      ? { kind: "youtube", videoId: item.videoId }
      : { kind: "twitch", channel: item.channel };
    // 窓があれば窓側の poll が処理する(2 重通知を避ける)。無ければ OS 通知で起こす
    if (wins.size > 0) continue;
    const n = new Notification({
      title: `${item.label} が配信開始`,
      body: "クリックで Multiview を開く",
      silent: false,
      icon: windowIcon(),
    });
    n.on("click", () => {
      const win = createWindow("default");
      openLiveInWindow(win, source);
    });
    n.show();
  }
}

function startTray() {
  tray = new Tray(windowIcon());
  tray.setToolTip("Multiview — ライブ監視中");
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: "Multiview を開く", click: () => createWindow("default") },
    { label: `ブロックしたリクエスト: ${blockedCount}`, enabled: false, id: "blocked" },
    { type: "separator" },
    { label: "終了", click: () => { app.quit(); } },
  ]));
  // ブロック数をたまに更新
  setInterval(() => {
    tray?.setContextMenu(Menu.buildFromTemplate([
      { label: "Multiview を開く", click: () => createWindow("default") },
      { label: `ブロックしたリクエスト: ${blockedCount}`, enabled: false, id: "blocked" },
      { type: "separator" },
      { label: "終了", click: () => { app.quit(); } },
    ]));
  }, 30_000);
}

// ── IPC(preload 経由で renderer の watch.js が使う)──

ipcMain.handle("mv:watch:list", () => ({ list: watch.list }));
ipcMain.handle("mv:watch:add", (_e, url) => watch.add(url));
ipcMain.handle("mv:watch:remove", (_e, id) => watch.remove(id).then(list => list ? { list } : { error: "not found" }));
ipcMain.handle("mv:live-check", () => watch.check());
ipcMain.handle("mv:new-window", () => {
  const prof = nextProfile();
  createWindow(prof);
  return { profile: prof };
});

// ── 起動 ─────────────────────────────────────

// 埋め込みプレイヤーのミュート解除をクリックなしで許可する
app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    const win = [...wins.values()][0];
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    } else {
      createWindow("default");
    }
  });

  app.whenReady().then(async () => {
    // 内蔵サーバ(静的配信 + 監視 API)。Web 版 serve.mjs と同じコードを使う
    try {
      await startServer(APP_PORT);
    } catch (e) {
      const msg = `ポート ${APP_PORT} が使用中のため起動できません(Web 版サーバを起動している場合は終了してください)。`;
      console.error(msg, e?.message ?? "");
      app.quit();
      return;
    }

    await watch.load();
    installAdblock(session.defaultSession);
    Menu.setApplicationMenu(null);

    createWindow("default");
    startTray();

    // 常駐監視ループ
    monitorOnce();
    setInterval(monitorOnce, 60_000);

    // デバッグ用: --shot=path.png で最初の窓を撮って終了
    if (shotArg) {
      const file = shotArg.slice("--shot=".length);
      const win = [...wins.values()][0];
      win.webContents.once("did-finish-load", async () => {
        await new Promise(r => setTimeout(r, 5000));
        const img = await win.webContents.capturePage();
        await fs.writeFile(file, img.toPNG());
        console.log("shot saved:", file, `blocked=${blockedCount}`);
        app.exit(0);
      });
    }

    // デバッグ用: --probe で IPC ブリッジと adblock の実ブロックを確認して終了
    if (probeArg) {
      const win = [...wins.values()][0];
      win.webContents.once("did-finish-load", async () => {
        await new Promise(r => setTimeout(r, 3000));
        try {
          const probe = await win.webContents.executeJavaScript(`(async () => {
            const bridge = window.multiview ? "bridge:ok" : "bridge:missing";
            if (!window.multiview) return bridge + " watch-list=? ad=? blocked=? slots=0";
            const listLen = (await window.multiview.watchList()).list.length;
            const adProbe = await fetch("https://securepubads.g.doubleclick.net/multiview-probe", { mode: "no-cors" }).then(() => "ad-NOT-blocked").catch(() => "ad-blocked");
            const slots = document.querySelectorAll("iframe.slot-iframe").length;
            return \`\${bridge} watch-list=\${listLen} \${adProbe} blocked=\${window.multiviewBlocked ?? "?"} slots=\${slots}\`;
          })()`);
          console.log("probe:", probe.replace("blocked=?", `blocked=${blockedCount}`));
        } catch (e) {
          console.error("probe error:", e.message);
        }
        app.exit(0);
      });
    }

    console.log("multiview-desktop: ready (tray 常駐)");
  });

  // 全窓を閉じても常駐する(トレイから終了)
  app.on("window-all-closed", () => { /* 常駐 */ });
}

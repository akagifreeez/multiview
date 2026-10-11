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

import { app, BrowserWindow, ipcMain, session, Tray, Menu, nativeImage, Notification, WebContentsView, webFrameMain } from "electron";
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

// ── WebContentsView(窓ごとのプレイヤー)──────
// 窓単位の音声分析(自動音声切替)には各窓が独立した webContents である必要があるため、
// プレイヤー部分を WebContentsView として親ウィンドウに重ねる。
// メインページは UI のみを描画し、スロット矩形を IPC(mv:set-slots)で送って配置する。

const viewManagers = new Map(); // windowId → manager

function managerFor(win) {
  let m = viewManagers.get(win.id);
  if (!m) {
    m = { win, views: new Map(), listenId: null, lastList: [] };
    viewManagers.set(win.id, m);
    win.on("closed", () => viewManagers.delete(win.id));
  }
  return m;
}

function playerUrlFor(item) {
  const q = new URLSearchParams();
  if (item.kind === "youtube") {
    q.set("kind", "youtube");
    q.set("v", item.videoId ?? "");
  } else {
    q.set("kind", "twitch");
    q.set("ch", item.channel ?? "");
  }
  return `http://127.0.0.1:${APP_PORT}/player.html?${q}`;
}

function applyLayout(m) {
  for (const item of m.lastList) {
    const view = m.views.get(item.id);
    if (view) view.setBounds(item.rect);
  }
}

function syncViews(event, list) {
  const win = BrowserWindow.fromWebContents(event.sender);
  const m = managerFor(win);
  m.lastList = Array.isArray(list) ? list : [];
  const keep = new Set(m.lastList.map(item => item.id));
  try {
    for (const item of m.lastList) {
      let view = m.views.get(item.id);
      const sourceKey = item.kind === "youtube" ? `y:${item.videoId}` : `t:${item.channel}`;
      if (!view) {
        view = new WebContentsView({
          webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
        });
      view.setBackgroundColor("#000000");
      view.mvKey = sourceKey;
      view.webContents.setAudioMuted(true); // 初期は無音(listen 指定で解除)
      if (argv.includes("--probe-auto")) {
        // デバッグ: フレームごとのロード状況(YouTube iframe が読めているか)
        view.webContents.on("did-frame-finish-load", async (_e, isMainFrame, frameProcessId, frameRoutingId) => {
          try {
            const frame = webFrameMain.fromId(frameProcessId, frameRoutingId);
            console.log("multiview: frame loaded main=" + isMainFrame + " " + (frame?.url ?? "?").slice(0, 90));
          } catch { }
        });
        view.webContents.on("did-fail-load", (_e, code, desc, url) => {
          console.log("multiview: frame fail", code, desc, (url ?? "").slice(0, 90));
        });
      }
      view.webContents.loadURL(playerUrlFor(item));
        view.webContents.on("enter-html-full-screen", () => {
          const [w, h] = win.getContentSize();
          view.setBounds({ x: 0, y: 0, width: w, height: h });
        });
        view.webContents.on("leave-html-full-screen", () => applyLayout(m));
        win.contentView.addChildView(view); // メインページ(UI)より前面に重なる
        m.views.set(item.id, view);
      } else if (view.mvKey !== sourceKey) {
        // 差し替え: 同じスロットで別の配信になった場合はビューを付け替える
        view.mvKey = sourceKey;
        view.webContents.setAudioMuted(true);
        view.webContents.loadURL(playerUrlFor(item));
      }
    }
    for (const [id, view] of [...m.views]) {
      if (!keep.has(id)) {
        win.contentView.removeChildView(view);
        m.views.delete(id);
        view.webContents.close();
        if (m.listenId === id) m.listenId = null;
      }
    }
    applyLayout(m);
    return true;
  } catch (e) {
    console.error("multiview: syncViews failed", e);
    throw e;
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

// スロットの配置(メインページから送られる矩形+ソース)でビューを同期する
ipcMain.handle("mv:set-slots", (event, list) => syncViews(event, list));
// exclusive listen: 指定スロットだけスピーカー音を有効にする(他は全て無音)
ipcMain.handle("mv:set-listen", (event, slotId) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const m = managerFor(win);
  m.listenId = slotId;
  for (const [id, view] of m.views) {
    view.webContents.setAudioMuted(id !== slotId);
  }
  return true;
});
// 音量(0-100)。ミュート状態と独立(解除時に反映される)
ipcMain.handle("mv:set-volume", (event, slotId, vol) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const view = managerFor(win).views.get(slotId);
  if (view) view.webContents.setVolume(Math.min(1, Math.max(0, (Number(vol) || 0) / 100)));
  return true;
});
// 自動音声切替用: 各ビューの音声を分析するための capture ID(要求元窓限定・10 秒有効)
ipcMain.handle("mv:capture-ids", (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const m = managerFor(win);
  return [...m.views.keys()].map(id => ({ id, sourceId: m.views.get(id).webContents.getMediaSourceId(event.sender) }));
});
ipcMain.handle("mv:reload-slot", (event, slotId) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const view = managerFor(win).views.get(slotId);
  if (view) view.webContents.reload();
  return true;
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

    // デバッグ用: --probe-auto で WebContentsView 版の音声分析と自動切替を確認して終了
    if (argv.includes("--probe-auto")) {
      const win = [...wins.values()][0];
      win.webContents.once("did-finish-load", async () => {
        try {
          await new Promise(r => setTimeout(r, 1500));
          // スロットを空にして自動切替 ON・監視の自動オープン OFF で再読み込み
          await win.webContents.executeJavaScript(
            `localStorage.setItem("multiview.default.slots.v2", "[]"); localStorage.setItem("multiview.default.autoListen", "on"); localStorage.setItem("multiview.default.autoOpen", "off"); location.reload();`);
          await new Promise(r => setTimeout(r, 2500));
          // 2 窓: lofi girl(長尺・音あり)+ twitch(オフライン無音)
          await win.webContents.executeJavaScript(`(() => {
            const d = (src) => window.dispatchEvent(new CustomEvent("multiview:open-live", { detail: { source: src } }));
            d({ kind: "youtube", videoId: "jfKfPfyJRdk" });
            d({ kind: "twitch", channel: "twitch" });
          })()`);
          // ビュー作成・キャプチャ確立・分析の安定を待つ
          await new Promise(r => setTimeout(r, 12000));
          const readState = `(() => {
            const slots = JSON.parse(localStorage.getItem("multiview.default.slots.v2") ?? "[]");
            const listen = slots.find(s => s.audio?.listen);
            return { listen: listen ? (listen.videoId ?? listen.channel) : "(none)" };
          })()`;
          const s1 = await win.webContents.executeJavaScript(readState);
          let lofiView = null;
          const d1 = await win.webContents.executeJavaScript(`JSON.stringify(window.__mvDebug?.() ?? null)`);
          const ids1 = await win.webContents.executeJavaScript(`(async () => JSON.stringify(await window.multiview.captureIds()))()`);
          console.log(`probe-auto: 自動切替後 listen=${s1.listen} (期待: jfKfPfyJRdk)`);
          console.log(`probe-auto debug: ${d1}`);
          console.log(`probe-auto capture-ids: ${ids1}`);
          const m = managerFor(win);
          // 実験①: ビュー(player.html)内でオシレーターを鳴らし、「ビュー→キャプチャ」通路を実証する
          for (const [id, view] of m.views) {
            const url = await view.webContents.getURL();
            if (url.includes("youtube")) {
              await view.webContents.executeJavaScript(`(async () => {
                window.__oc?.close();
                window.__oc = new AudioContext();
                const o = window.__oc.createOscillator();
                o.frequency.value = 440;
                const g = window.__oc.createGain();
                g.gain.value = 0.2;
                o.connect(g); g.connect(window.__oc.destination);
                o.start();
                return "osc-on";
              })()`);
              console.log(`probe-auto: osc started in view ${id.slice(0, 8)}`);
              lofiView = view;
              break;
            }
          }
          await new Promise(r => setTimeout(r, 5000));
          const d2 = await win.webContents.executeJavaScript(`JSON.stringify(window.__mvDebug?.() ?? null)`);
          console.log(`probe-auto debug(ビューオシレーター中): ${d2}`);
          // 実験②: lofi ビュー内から YouTube の再生状態を取得
          if (lofiView) {
            const ps = await lofiView.webContents.executeJavaScript(`(new Promise(resolve => {
              const f = document.getElementById("p");
              const h = e => {
                try {
                  const d = JSON.parse(e.data);
                  if (d.event === "infoDelivery" && d.info && d.info.playerState !== undefined) {
                    resolve({ playerState: d.info.playerState, currentTime: Math.round((d.info.currentTime ?? 0) * 10) / 10, muted: d.info.muted });
                  }
                } catch {}
              };
              window.addEventListener("message", h);
              f.contentWindow.postMessage(JSON.stringify({ event: "listening", id: 1, channel: "widget" }), "*");
              setTimeout(() => resolve("timeout"), 2500);
            }))`).catch(e => "exec-err:" + e.message);
            console.log(`probe-auto: lofi player state=${JSON.stringify(ps)}`);
          }
          // オシレーター停止
          for (const [, view] of m.views) {
            view.webContents.executeJavaScript(`window.__oc?.close()`).catch(() => { });
          }
          // 手動で twitch(無音)窓へ切り替える
          await win.webContents.executeJavaScript(`(() => {
            const slots = JSON.parse(localStorage.getItem("multiview.default.slots.v2") ?? "[]");
            const twSlot = slots.find(s => s.channel === "twitch");
            const root = [...document.querySelectorAll(".slot")].find(r => r.dataset.id === twSlot?.id);
            root?.querySelector(".slot-listen")?.click();
          })()`);
          // 手動猶予(5 秒)+ハステリシス(2 秒)をまたいで戻るか
          await new Promise(r => setTimeout(r, 9000));
          const s2 = await win.webContents.executeJavaScript(readState);
          const d3 = await win.webContents.executeJavaScript(`JSON.stringify(window.__mvDebug?.() ?? null)`);
          console.log(`probe-auto: 無音窓手動切替の 9 秒後 listen=${s2.listen} (期待: lofi に自動で戻る)`);
          console.log(`probe-auto debug: ${d3}`);
          const img = await win.webContents.capturePage();
          await fs.writeFile("/tmp/mv-wcv.png", img.toPNG());
          console.log("shot saved: /tmp/mv-wcv.png");
        } catch (e) {
          console.error("probe-auto error:", e.message);
        }
        app.exit(0);
      });
    }

    console.log("multiview-desktop: ready (tray 常駐)");
  });

  // 全窓を閉じても常駐する(トレイから終了)
  app.on("window-all-closed", () => { /* 常駐 */ });
}

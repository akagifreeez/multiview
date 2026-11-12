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
import { promises as fs, createWriteStream, existsSync } from "node:fs";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { WatchManager } from "../scripts/watch-core.mjs";
import { startServer } from "../scripts/serve.mjs";
import { ytRecentVideos, twRecentVideos, ytVideoStartTs, setYoutubeCookieProvider, sourceKeyOf, isSourceOpenInView } from "../scripts/watch-core.mjs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { AdblockEngine } = require("../electron/adblock.cjs");

// 常駐視聴アプリなので、主プロセスの予期しない例外で窓ごと落ちないようにする。
// 実際に観測されたのは undici 内部の assert(!this.paused)(ストリーミング中断と
// ソケット切断のレース)。例外はログに残して続行する
process.on("uncaughtException", (e) => {
  console.error("multiview: uncaughtException (無視して続行)", e);
});
process.on("unhandledRejection", (e) => {
  console.error("multiview: unhandledRejection (無視して続行)", e);
});

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// インストール版(パッケージ)では本体は読み取り専用の app.asar 内にあるため、
// 可変データ(監視リスト・広告フィルタのキャッシュ)は userData へ置く。
// 開発版(npm run desktop)は従来どおりプロジェクトの data/ を使う
const DATA_DIR = app.isPackaged ? app.getPath("userData") : path.join(ROOT, "data");
const WATCH_FILE = path.join(DATA_DIR, "watch.json");
// 固定(localStorage の永続先 origin がポートに依存するため)。例外的に
// MULTIVIEW_PORT で変えられるのはテスト用(本番利用は必ず既定 8813)
const APP_PORT = Number(process.env.MULTIVIEW_PORT) || 8813;
// テスト用ポートのときは userData も分離する(稼働中の本体と
// キャッシュ/フィルタ/監視リストを奪い合わない)
if (APP_PORT !== 8813) {
  app.setPath("userData", path.join(app.getPath("userData"), "test-" + APP_PORT));
}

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

// ── EasyList フィルタエンジン(本格 adblock)──
// EasyList + ABPJF(日本語)をダウンロードしてパターンマッチでブロックする。
// リストは data/filters/ にキャッシュし、24 時間ごとに更新する。
// 失敗時は前回のキャッシュ(またはドメインブロックのみ)で続行する。

const FILTER_SOURCES = [
  "https://easylist.to/easylist/easylist.txt",
  "https://raw.githubusercontent.com/k2jp/abp-japanese-filters/master/abpjf.txt",
];
const FILTERS_DIR = path.join(DATA_DIR, "filters");
const FILTERS_MAX_AGE = 24 * 60 * 60 * 1000;
const adblock = new AdblockEngine();
let adblockReady = false;

async function downloadFilters() {
  await fs.mkdir(FILTERS_DIR, { recursive: true });
  let combined = "";
  for (const url of FILTER_SOURCES) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(30000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      combined += await res.text() + "\n";
    } catch (e) {
      console.error("multiview: filter download failed:", url.slice(0, 60), e.message);
    }
  }
  if (!combined) throw new Error("no filter list downloaded");
  await fs.writeFile(path.join(FILTERS_DIR, "combined.txt"), combined, "utf8");
  await fs.writeFile(path.join(FILTERS_DIR, "updated-at"), String(Date.now()), "utf8");
  return combined;
}

async function loadFilters(force = false) {
  const stampFile = path.join(FILTERS_DIR, "updated-at");
  const cacheFile = path.join(FILTERS_DIR, "combined.txt");
  let text = null;
  const cachedAt = Number(await fs.readFile(stampFile, "utf8").catch(() => 0));
  const fresh = Date.now() - cachedAt < FILTERS_MAX_AGE;
  if (!force && fresh) {
    text = await fs.readFile(cacheFile, "utf8").catch(() => null);
  }
  if (!text) {
    try {
      text = await downloadFilters();
    } catch {
      text = await fs.readFile(cacheFile, "utf8").catch(() => null);
      if (!text) {
        console.error("multiview: adblock filters unavailable (domain block only)");
        return false;
      }
    }
  }
  const n = adblock.loadFromText(text);
  adblockReady = true;
  console.log(`multiview: adblock filters loaded (${n} rules, version ${adblock.listVersion})`);
  return true;
}

function installAdblock(ses) {
  ses.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*"] }, (details, callback) => {
    const url = details.url;
    // EasyList パターンマッチ(ロード済みなら常に評価)
    if (adblockReady) {
      const referrer = details.referrer ?? "";
      const sourceDomain = referrer ? (referrer.match(/^https?:\/\/([^/?#]+)/i)?.[1] ?? null) : null;
      if (adblock.shouldBlock(url, sourceDomain, details.resourceType)) {
        blockedCount++;
        callback({ cancel: true });
        return;
      }
    }
    // 従来のドメインブロック(EasyList が無い時間の保険)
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

// opts.throttle=false で背景時の rAF/タイマー抑制を無効化(画面外に置く --probe-free 用。
// 通常窓は抑制のままだと画面外プローブで pushLayout の rAF が流れなくなるため)
function createWindow(profile = "default", opts = {}) {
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
      backgroundThrottling: opts.throttle !== false,
    },
  });
  wins.set(profile, win);

  // デバッグ: MULTIVIEW_LOG=1 で起動すると renderer のコンソールをこのプロセスに出す
  if (process.env.MULTIVIEW_LOG === "1") {
    win.webContents.on("console-message", (_e, _level, message, line, sourceId) => {
      const file = String(sourceId).split(/[\\/]/).pop();
      console.log(`[ui] ${String(message).slice(0, 220)} (${file}:${line})`);
    });
  }

  // ウィンドウ内からの window.open も同一プロファイルの新窓として扱う
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith(`http://127.0.0.1:${APP_PORT}`) || url.startsWith("about:blank")) {
      return { action: "deny" };
    }
    return { action: "allow", overrideBrowserWindowOptions: { autoHideMenuBar: true } };
  });

  // ページ再読み込み(F5 / mv:reload-profile)で renderer の chatOpen は未保存のため
  // 「閉」に戻る。main 側のチャットビューを残すと旧矩形のまま最前面に居座り動画と
  // 重なるため、メインフレームの再読み込みで一緒に破棄して状態を揃える
  win.webContents.on("did-start-navigation", (_e, _url, _isInPlace, isMainFrame) => {
    if (!isMainFrame) return;
    const m = viewManagers.get(win.id);
    if (!m?.chatViews) return;
    for (const slotId of [...m.chatViews.keys()]) disposeChatView(m, win, slotId);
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
    m = { win, views: new Map(), lastList: [] };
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
    if (item.video) q.set("vod", item.video); // アーカイブ(VOD)
    else q.set("ch", item.channel ?? "");
  }
  if (item.wait) q.set("wait", "1"); // 配信待機枠(開始時に自動再生へ切り替え)
  return `http://127.0.0.1:${APP_PORT}/player.html?${q}`;
}

function applyLayout(m) {
  for (const item of m.lastList) {
    const view = m.views.get(item.id);
    if (view) view.setBounds(item.rect);
  }
}

function syncViews(event, payload) {
  // payload: { hidden: モーダル表示中か, list: スロット矩形+ソース }
  // モーダル中もビューは破棄しない(visible だけ切る)。破棄すると再生位置が
  // リセットされ、音声キャプチャも切れて無音になる(過去の不具合)
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) return false; // 終了時のレースで sender が既に無いことがある
  const m = managerFor(win);
  const list = Array.isArray(payload?.list) ? payload.list : [];
  const hidden = !!payload?.hidden;
  if (argv.includes("--probe")) console.log(`multiview: syncViews called hidden=${hidden} items=${list.length}`);
  m.lastList = list;
  const keep = new Set(list.map(item => item.id));
  try {
    for (const item of list) {
      let view = m.views.get(item.id);
      const sourceKey = sourceKeyOf(item);
      if (!view) {
      view = new WebContentsView({
        webPreferences: {
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          preload: path.join(ROOT, "electron", "player-preload.cjs"),
        },
      });
      view.setBackgroundColor("#000000");
      view.mvKey = sourceKey;
      view.webContents.setAudioMuted(true); // 初期は無音(listen 指定で解除)
      // デバッグ: MULTIVIEW_LOG=1 でビュー内のコンソールも出す(埋め込みエラーの切り分け)
      if (process.env.MULTIVIEW_LOG === "1") {
        view.webContents.on("console-message", (_e, _level, message) => {
          console.log(`[view ${String(sourceKey).slice(0, 12)}] ${String(message).slice(0, 180)}`);
        });
      }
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
        // renderer に新ビューの音声キャプチャをすぐ張らせる(🔊までの遅延削減)
        win.webContents.send("mv:views-changed");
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
      }
    }
    applyLayout(m);
    // モーダル中は全ビューを隠す(再生と capture は生き続ける)。
    // 自由配置のドラッグ中は掴んだ1窓(item.hide=true でない)だけを生かし、
    // 他を隠す=掴んだ窓の動画が生きたまま動く(擬似Windows風)
    for (const item of list) {
      const vis = !hidden && !item.hide;
      m.views.get(item.id)?.setVisible(vis);
      m.chatViews?.get(item.id)?.setVisible(vis);
    }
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
    // この配信が既にどれかの窓で開いているなら OS 通知は出さない(窓内の表示で足りる)。
    // 開いていなければ、他の窓が開いていても OS 通知で伝える。旧実装の
    // 「窓が1つでもあれば通知無し」だと、既定窓を閉じて p=2 のみ・自動オープン off
    // で運用したときに配信開始が誰にも通知されなかった
    if (isSourceOpenInView(source, viewManagers.values())) continue;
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
  // メニューは 1 回だけ作る(定期的な再生成はオブジェクトを溜める)。ブロック数は tooltip で更新
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: "Multiview を開く", click: () => createWindow("default") },
    { type: "separator" },
    { label: "終了", click: () => { app.quit(); } },
  ]));
  setInterval(() => {
    tray?.setToolTip(`Multiview — ライブ監視中 (ブロック済みリクエスト ${blockedCount})`);
  }, 30_000);
}

// ── IPC(preload 経由で renderer の watch.js が使う)──

ipcMain.handle("mv:watch:list", () => ({ list: watch.list }));
ipcMain.handle("mv:watch:add", (_e, url) => watch.add(url));
ipcMain.handle("mv:watch:remove", (_e, id) => watch.remove(id).then(list => {
  // 前回ライブ状態(lastLive)も掃除する。残っていると削除→再追加時に旧状態(true)
  // から始まり、最初の配信開始が通知されない
  if (list) lastLive.delete(id);
  return list ? { list } : { error: "not found" };
}));
ipcMain.handle("mv:live-check", () => watch.check());
ipcMain.handle("mv:new-window", () => {
  const prof = nextProfile();
  createWindow(prof);
  return { profile: prof };
});

// 指定スロットのビューを前面へ(自由配置で窓が重なったときの視認用)。
// z-order の公式 API はないため、contentView への再登録(=末尾追加)で前面化する。
// renderer にも通知し、窓バー/グリップの HTML 側の重なりも揃える
function raiseViewById(win, m, slotId) {
  const view = m.views.get(slotId);
  if (!view) return false;
  win.contentView.removeChildView(view);
  win.contentView.addChildView(view);
  const cv = m.chatViews?.get(slotId);
  if (cv) { win.contentView.removeChildView(cv); win.contentView.addChildView(cv); }
  win.webContents.send("mv:view-raised", slotId);
  return true;
}

// スロットの配置(メインページから送られる矩形+ソース)でビューを同期する
ipcMain.handle("mv:set-slots", (event, list) => syncViews(event, list));
// 同期版: ドラッグ中の追従遅れ(1フレーム)を無くすため renderer をブロックして
// setBounds を入力フレーム内に済ませる
ipcMain.on("mv:set-slots-sync", (event, payload) => {
  event.returnValue = true;
  syncViews(event, payload);
});
// 指定スロットのビューを前面へ(UI バーのドラッグ開始時など)
ipcMain.handle("mv:raise-view", (event, slotId) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  return raiseViewById(win, managerFor(win), slotId);
});
// 動画(ビュー内 player.html)のクリック=その窓を前面へ(Windows のウィンドウと同じ)
ipcMain.on("mv:view-focus", (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) return;
  const m = managerFor(win);
  for (const [id, view] of m.views) {
    if (view.webContents === event.sender) {
      raiseViewById(win, m, id);
      return;
    }
  }
});
// プレイヤー内コマンド(webContents.setVolume は Electron 44 に存在しないため、
// 音量などは player.html 経由で YouTube/Twitch のプレイヤー API に送る)
ipcMain.handle("mv:player-command", (event, slotId, func, args) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const view = managerFor(win).views.get(slotId);
  if (view) view.webContents.send("player-command", { mv: "player-command", func, args: args ?? [] });
  return true;
});
// ── コメントパネル ──
// Twitch/YouTube とも本家のポップアップページをそのままビューで読む。
// Twitch: https://www.twitch.tv/popout/{channel}/chat?popout=(ユーザー提供の URL 形式)
// YouTube: https://www.youtube.com/live_chat?v=…&is_popout=1
// 本家チャットの見た目のまま出て、ログイン Cookie も session 共有で反映される。

// 自動音声切替用: 各ビューの音声を分析するための capture ID(要求元窓限定・10 秒有効)
ipcMain.handle("mv:capture-ids", (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const m = managerFor(win);
  return [...m.views.keys()].map(id => ({ id, sourceId: m.views.get(id).webContents.getMediaSourceId(event.sender) }));
});

// アーカイブ閲覧・時間同期
ipcMain.handle("mv:archive-list", (_e, ch) => ch?.kind === "twitch" ? twRecentVideos(ch.channel) : ytRecentVideos(ch?.channelId));
ipcMain.handle("mv:video-start-ts", (_e, videoId) => ytVideoStartTs(videoId));
ipcMain.handle("mv:player-state", (event, slotId) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const view = managerFor(win).views.get(slotId);
  if (!view) return null;
  return view.webContents.executeJavaScript("window.getState ? window.getState() : null").catch(() => null);
});

// ── 字幕(ローカル whisper.cpp サーバ)──
// whisper-server.exe(whisper.cpp CUDA ビルド)+ kotoba-whisper(日本語特化)を
// 常駐させ、renderer から届いた 16kHz mono PCM チャンクを文字起こしして戻す。
// エンジンが無い場合は初回有効化時に自動ダウンロードする
const CAPTION_PORT = 9178 + (APP_PORT - 8813); // テスト用ポートのときは字幕サーバもずらす
const TOOLS_DIR = app.isPackaged ? path.join(app.getPath("userData"), "whisper") : path.join(ROOT, "tools", "whisper");
const CAPTION_MODEL = path.join(TOOLS_DIR, "ggml-kotoba-whisper-v2.0-q5_0.bin");
const CAPTION_ZIP_URL = "https://github.com/ggml-org/whisper.cpp/releases/download/b5454/whisper-bin-win-cuda-12.4.0-x64.zip";
const CAPTION_MODEL_URL = "https://huggingface.co/kotoba-tech/kotoba-whisper-v2.0-ggml/resolve/main/ggml-kotoba-whisper-v2.0-q5_0.bin";
let captionSrv = null;
let captionExeResolved = null;

function resolveCaptionExe() {
  if (captionExeResolved && existsSync(captionExeResolved)) return captionExeResolved;
  const direct = path.join(TOOLS_DIR, "whisper-server.exe");
  if (existsSync(direct)) return (captionExeResolved = direct);
  // 1 階層下も探す(zip がフォルダ入りで展開される場合)
  try {
    const syncFs = require("node:fs");
    for (const d of syncFs.readdirSync(TOOLS_DIR, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const cand = path.join(TOOLS_DIR, d.name, "whisper-server.exe");
      if (existsSync(cand)) return (captionExeResolved = cand);
    }
  } catch { }
  return null;
}

function ensureCaptionServer() {
  const exe = resolveCaptionExe();
  if (!exe || !existsSync(CAPTION_MODEL)) return null;
  if (captionSrv) return captionSrv;
  captionSrv = spawn(exe, ["-m", CAPTION_MODEL, "--host", "127.0.0.1", "--port", String(CAPTION_PORT), "--language", "ja", "-t", "4",
    // レイテンシ上限化: 雑音の多い実配信音声で温度フォールバック連鎖やビーム探索が
    // 発動すると 1 チャンクの推論が数十秒になり、直列処理のサーバの待ち行列が
    // 溢れて字幕が止まる。速度優先で打ち切りを固定する
    "-nf", "-bs", "1", "-bo", "1"], {
    windowsHide: true, stdio: ["ignore", "pipe", "pipe"], cwd: path.dirname(exe),
  });
  captionSrv.stderr.on("data", (d) => console.error("[whisper]", String(d).trim().slice(0, 200)));
  captionSrv.stdout.on("data", () => { });
  captionSrv.on("exit", () => { captionSrv = null; });
  captionSrv.on("error", () => { captionSrv = null; });
  return captionSrv;
}

function toastAllWindows(message) {
  for (const [, w] of wins) {
    if (!w.isDestroyed()) w.webContents.send("mv:toast", message);
  }
}

async function downloadFile(url, dest, note) {
  // 応答待ちとデータ間の滞留にタイムアウトを付ける。これが無いと DL がスタックした
  // ときに呼び出し元の finally へ到達せず、字幕ボタン(captionsBtn.disabled)が
  // 永久に戻らない。低速でもデータが流れている間は切らない(停滞検出型)
  const STALL_MS = 60_000;
  const ctrl = new AbortController();
  const headerTimer = setTimeout(() => ctrl.abort(new Error(`応答がタイムアウトしました (${note})`)), STALL_MS);
  let res;
  try {
    res = await fetch(url, { signal: ctrl.signal });
  } finally {
    clearTimeout(headerTimer); // 応答が来たら以降は停滞タイマーで管理する
  }
  if (!res.ok) throw new Error(`HTTP ${res.status} (${note})`);
  const total = Number(res.headers.get("content-length") ?? 0);
  let done = 0, last = 0;
  const out = createWriteStream(dest);
  let stall = null;
  const armStall = () => {
    clearTimeout(stall);
    stall = setTimeout(() => res.body.destroy(new Error(`ダウンロードが停滞しました (${note})`)), STALL_MS);
  };
  armStall();
  try {
    await new Promise((resolve, reject) => {
      res.body.on("data", (c) => {
        done += c.length;
        const now = Date.now();
        if (total && now - last > 15000) {
          last = now;
          toastAllWindows(`${note} ${Math.round(done / total * 100)}%`);
        }
        armStall();
      });
      res.body.pipe(out);
      out.on("finish", resolve);
      out.on("error", reject);
      res.body.on("error", reject);
    });
  } finally {
    clearTimeout(stall);
  }
}

function extractZip(zip, dest) {
  return new Promise((resolve, reject) => {
    const p = spawn("powershell", ["-NoProfile", "-Command",
      `Expand-Archive -LiteralPath '${zip}' -DestinationPath '${dest}' -Force`], { windowsHide: true });
    p.on("exit", (code) => code === 0 ? resolve() : reject(new Error("展開に失敗しました (" + code + ")")));
    p.on("error", reject);
  });
}

ipcMain.handle("mv:caption:engine", async (event) => {
  const send = (m) => { try { BrowserWindow.fromWebContents(event.sender)?.webContents.send("mv:toast", m); } catch { } };
  try {
    if (resolveCaptionExe() && existsSync(CAPTION_MODEL)) return { ok: true };
    await fs.mkdir(TOOLS_DIR, { recursive: true });
    if (!resolveCaptionExe()) {
      send("字幕: 推論エンジンをダウンロード中(約650MB・数分)…");
      const zip = path.join(TOOLS_DIR, "whisper-cuda.zip");
      await downloadFile(CAPTION_ZIP_URL, zip, "字幕: エンジン");
      send("字幕: 展開中…");
      await extractZip(zip, TOOLS_DIR);
      await fs.rm(zip, { force: true });
    }
    if (!resolveCaptionExe()) throw new Error("whisper-server.exe が見つかりません(zip の構造が想定外)");
    if (!existsSync(CAPTION_MODEL)) {
      send("字幕: モデルをダウンロード中(約540MB)…");
      await downloadFile(CAPTION_MODEL_URL, CAPTION_MODEL, "字幕: モデル");
    }
    return { ok: true };
  } catch (e) {
    console.error("multiview: caption engine setup failed:", e.message);
    return { error: e.message };
  }
});

function wavFromPcm(pcm) {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0);
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write("WAVE", 8);
  h.write("fmt ", 12);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(16000, 24);
  h.writeUInt32LE(32000, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36);
  h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

ipcMain.handle("mv:caption:chunk", async (event, slotId, abuf) => {
  try {
    const srv = ensureCaptionServer();
    if (!srv) return { error: "engine-missing" };
    const pcm = Buffer.from(abuf ?? []);
    if (!pcm.length) return { ok: true };
    const wav = wavFromPcm(pcm);
    const boundary = "----mv" + Date.now();
    const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="c.wav"\r\nContent-Type: audio/wav\r\n\r\n`);
    const tail = Buffer.from(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="response_format"\r\n\r\ntext\r\n--${boundary}--\r\n`);
    const res = await fetch(`http://127.0.0.1:${CAPTION_PORT}/inference`, {
      method: "POST",
      headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
      body: Buffer.concat([head, wav, tail]),
      // チャンクは 12 秒以下の音声。応答がこれ以上掛かるなら諦めて次に進む
      // (取り残された 1 チャンクで字幕全体が止まらないように)
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`whisper HTTP ${res.status}`);
    let text = (await res.text()).trim();
    try { const j = JSON.parse(text); text = String(j.text ?? "").trim(); } catch { }
    // 字幕はプレイヤー(ビュー内)に直接重ねて表示する
    const view = managerFor(BrowserWindow.fromWebContents(event.sender)).views.get(slotId);
    view?.webContents.send("mv:player-caption", text.replace(/\s+/g, " "));
    return { ok: true };
  } catch (e) {
    return { error: e.message };
  }
});

// サーバが要求に応答できるようになるまで待つ(モデルロード中は接続拒否になる)
function waitForCaptionServer(timeoutMs = 40000) {
  const t0 = Date.now();
  return new Promise((resolve) => {
    const ping = async () => {
      try {
        const res = await fetch(`http://127.0.0.1:${CAPTION_PORT}/`, { signal: AbortSignal.timeout(1500) });
        if (res.status < 500) return resolve(true);
      } catch { }
      if (Date.now() - t0 > timeoutMs) return resolve(false);
      setTimeout(ping, 500);
    };
    ping();
  });
}

ipcMain.handle("mv:caption:prewarm", async () => {
  try {
    if (!ensureCaptionServer()) return { error: "engine-missing" };
    const ready = await waitForCaptionServer();
    return ready ? { ok: true } : { error: "server-timeout" };
  } catch (e) {
    return { error: e.message };
  }
});

// 字幕ONのとき、字幕表示に対応していない古い player.html のビュー(アプリ更新前に
// 作られたもの)を一回だけ再読み込みする。ビューは作り直されない限り古いページの
// ままなので、これをしないと字幕がどこにも表示されない
ipcMain.handle("mv:caption:repair", async (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) return { ok: false };
  const m = managerFor(win);
  let reloaded = 0;
  for (const [, view] of m.views) {
    if (view.webContents.isDestroyed()) continue;
    try {
      const ok = await Promise.race([
        view.webContents.executeJavaScript(`!!(window.playerBridge && window.playerBridge.onCaption)`),
        new Promise(r => setTimeout(() => r(false), 1500)),
      ]);
      if (!ok) { view.webContents.reload(); reloaded++; }
    } catch { }
  }
  return { ok: true, reloaded };
});

// 字幕ONの間、Twitch プレイヤーが負荷で一時停止したまま放置されないよう
// 5 秒ごとに paused を見て自動再生する(モデルロード/推論スパイクの揺り戻し対策)
let captionActive = false;
ipcMain.on("mv:caption:active", (_e, on) => { captionActive = !!on; });
setInterval(() => {
  if (!captionActive) return;
  for (const [, w] of wins) {
    if (w.isDestroyed()) continue;
    const m = managerFor(w);
    for (const [slotId, view] of m.views) {
      if (view.webContents.isDestroyed()) continue;
      if (!/kind=twitch/.test(view.webContents.getURL())) continue;
      for (const f of view.webContents.mainFrame.framesInSubtree) {
        if (!/twitch\.tv/.test(f.url)) continue;
        Promise.race([
          f.executeJavaScript(`(() => { const v = document.querySelector("video"); if (v && v.paused && v.readyState >= 2) v.play().catch(() => {}); return true; })()`),
          new Promise(r => setTimeout(() => r("timeout"), 2000)),
        ]).catch(() => { });
      }
    }
  }
}, 5000);

app.on("before-quit", () => {
  try { captionSrv?.kill(); } catch { }
});

ipcMain.handle("mv:chat:subscribe", (event, slotId, payload) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const m = managerFor(win);
  let view = m.chatViews?.get(slotId);
  if (!view) {
    // 本家のポップアップページ(外部サイト)をそのまま読むため preload は付けない
    view = new WebContentsView({
      webPreferences: {
        contextIsolation: true, nodeIntegration: false, sandbox: true,
      },
    });
    view.setBackgroundColor("#1e1e20");
    m.chatViews ??= new Map();
    m.chatViews.set(slotId, view);
    win.contentView.addChildView(view);

    if (payload?.kind === "youtube") {
      // YouTube: 本家の live_chat ポップアップをそのまま読む(ログイン Cookie も共有)
      view.webContents.loadURL(`https://www.youtube.com/live_chat?is_popout=1&v=${encodeURIComponent(payload.videoId)}`);
    } else {
      // Twitch: 本家のポップアップチャットをそのまま読む(本家の見た目・ログイン共有)
      view.webContents.loadURL(`https://www.twitch.tv/popout/${encodeURIComponent(payload?.channel ?? "")}/chat?popout=`);
    }
  }
  return { ok: true };
});

// チャットビューの後片付け(ビュー破棄)。unsubscribe/remove で共用
function disposeChatView(m, win, slotId) {
  const view = m.chatViews?.get(slotId);
  if (!view) return false;
  win.contentView.removeChildView(view);
  m.chatViews.delete(slotId);
  try { view.webContents.close(); } catch { }
  return true;
}

ipcMain.handle("mv:chat:unsubscribe", (event, slotId) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  disposeChatView(managerFor(win), win, slotId);
  return { ok: true };
});

// チャットパネルの矩形(動画の右側 30%)を renderer から受け取って配置
ipcMain.handle("mv:chat:set-bounds", (event, slotId, rect) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const view = managerFor(win).chatViews?.get(slotId);
  if (view && rect?.width > 2) view.setBounds(rect);
  return true;
});

ipcMain.handle("mv:chat:remove-slot", (event, slotId) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  disposeChatView(managerFor(win), win, slotId);
  return { ok: true };
});

// 指定プロファイルのウィンドウを再読み込み(窓の移動先での反映用)。
// 移動(⇥)起因の再読み込みでは初回スキャンの自動オープンを止める
// (移動のたびに監視対象が全部開いていた)
ipcMain.handle("mv:reload-profile", (_e, profile) => {
  const win = wins.get(String(profile));
  if (win) {
    win.webContents.executeJavaScript(`sessionStorage.setItem("mvSkipFirstScan", "1")`)
      .catch(() => { })
      .finally(() => win.webContents.reload());
  }
  return { ok: true };
});
// 開いているウィンドウのプロファイル一覧(⇥移動メニューの候補絞り込み用・自分は除く)
ipcMain.handle("mv:open-profiles", (event) => {
  const cur = BrowserWindow.fromWebContents(event.sender);
  const out = [];
  for (const [profile, w] of wins) {
    if (w !== cur && !w.isDestroyed()) out.push(profile);
  }
  return out;
});

// ログイン窓: YouTube/Twitch をブラウザとして開き、ログイン Cookie を
// session.defaultSession(ビューと共有)に保存する。embed からのログイン導線は
// 存在しないため、この窓で一度ログインしてもらう
const LOGIN_SITES = {
  youtube: "https://accounts.google.com/ServiceLogin?continue=https%3A%2F%2Fwww.youtube.com%2F",
  twitch: "https://www.twitch.tv/login",
};
const loginWins = new Set();

ipcMain.handle("mv:open-login", (_e, service) => {
  const url = LOGIN_SITES[service];
  if (!url) return { error: "unknown service" };
  const win = new BrowserWindow({
    width: 1100,
    height: 820,
    title: service === "youtube" ? "Multiview — YouTube ログイン" : "Multiview — Twitch ログイン",
    autoHideMenuBar: true,
    backgroundColor: "#1e1e20",
    icon: windowIcon(),
    // session.defaultSession(ビューと共有)を使うため webPreferences は既定のまま
  });
  loginWins.add(win);
  win.on("closed", () => loginWins.delete(win));
  // ログインが済んだ(トップページに戻った)らユーザーが閉じる。案内を出して待つ
  win.loadURL(url);
  return { ok: true };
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

// 内蔵サーバの /api/status で窓の状態を外部から確認できるようにする(デバッグ・遠隔確認用)
// /api/set-slots で窓構成を外部から指示できる(自機の自動化用・ループバックのみ)。
// renderer の localStorage を書き換えてリロードする形なので、既存窓は全て入れ替わる
function desktopStatus() {
  return {
    windows: [...viewManagers.entries()].map(([winId, m]) => ({
      windowId: winId,
      views: [...m.views].map(([id, view]) => ({
        id: id.slice(0, 8),
        source: view.mvKey ?? "?",
        muted: view.webContents.isAudioMuted(),
        url: (view.webContents.getURL() ?? "").slice(0, 90),
      })),
    })),
  };
}

async function setSlotsExternal(slots) {
  const win = [...wins.values()][0];
  if (!win) return { error: "no window" };
  const clean = slots
    .map(s => s.kind === "youtube"
      ? { id: crypto.randomUUID(), kind: "youtube", videoId: s.videoId, audio: { volume: 100, listen: false } }
      : { id: crypto.randomUUID(), kind: "twitch", channel: s.channel, audio: { volume: 100, listen: false } })
    .filter(s => (s.kind === "youtube" && /^[\w-]{11}$/.test(s.videoId)) || (s.kind === "twitch" && /^[A-Za-z0-9_]{3,25}$/.test(s.channel)));
  // リロード直後の監視 poll による自動オープン(ライブ検知→追加)を 90 秒止める。
  // ないと「セット→検知で追加→増える」を繰り返す
  await win.webContents.executeJavaScript(
    `localStorage.setItem("multiview.externalHoldUntil", String(Date.now() + 90000));
     localStorage.setItem("multiview.default.slots.v2", ${JSON.stringify(JSON.stringify(clean))});
     location.reload();`);
  return { ok: true, count: clean.length };
}

  app.whenReady().then(async () => {
    // インストール版の初回起動: 同梱の監視リストがあれば userData へ引き継ぐ。
    // 下の watch.load()(startServer 内の共有ロードを含む)より前に行う
    if (app.isPackaged) {
      try {
        await fs.access(WATCH_FILE);
      } catch {
        await fs.copyFile(path.join(ROOT, "data", "watch.json"), WATCH_FILE).catch(() => { });
      }
    }
    // 内蔵サーバ(静的配信 + 監視 API)。API は main 側と同じ WatchManager を使う
    // (startServer 内で別インスタンスを作らせると API 経由の追加が監視・IPC に反映されない)
    try {
      await startServer(APP_PORT, { status: desktopStatus, setSlots: setSlotsExternal, watch });
    } catch (e) {
      const msg = `ポート ${APP_PORT} が使用中のため起動できません(Web 版サーバを起動している場合は終了してください)。`;
      console.error(msg, e?.message ?? "");
      app.quit();
      return;
    }

    await watch.load();
    // EasyList のロードは背景で行う(初回は DL に数十秒かかるため、ブロックは後から効き始める)
    loadFilters().catch(() => { });
    // 24 時間ごとにフィルタを更新
    setInterval(() => loadFilters(true).catch(() => { }), 24 * 60 * 60 * 1000);
    installAdblock(session.defaultSession);
    // 監視(ライブ判定/アーカイブ取得)にもログイン Cookie を使う。
    // メンバー限定の配信・動画は未ログインでは公開データに現れないため
    setYoutubeCookieProvider(async () => {
      try {
        const cookies = await session.defaultSession.cookies.get({ url: "https://www.youtube.com" });
        return cookies.map(c => `${c.name}=${c.value}`).join("; ") || null;
      } catch { return null; }
    });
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
            const raw = localStorage.getItem("multiview.default.slots.v2");
            const domSlots = document.querySelectorAll(".slot").length;
            const stages = [...document.querySelectorAll(".slot-stage")].map(s => Math.round(s.getBoundingClientRect().width));
            const autoOpen = localStorage.getItem("multiview.default.autoOpen");
            const hold = Number(localStorage.getItem("multiview.externalHoldUntil") ?? 0);
            const holdRemain = Math.round((hold - Date.now()) / 1000);
            return \`\${bridge} watch-list=\${listLen} \${adProbe} slots=\${slots} domSlots=\${domSlots} stageW=\${stages.join(",")} autoOpen=\${autoOpen} holdRemain=\${holdRemain}s raw=\${raw}\`;
          })()`);
          console.log("probe:", probe.replace("blocked=?", `blocked=${blockedCount}`));
        } catch (e) {
          console.error("probe error:", e.message);
        }
        app.exit(0);
      });
    }

    // デバッグ用: --probe-free で自由配置(矩形配置/ドラッグ中のビュー非表示/前面化)を実走して終了。
    // 専用プロファイル probefree を使うため既存の localStorage には触れない
    if (argv.includes("--probe-free")) {
      // 字幕テスト用: ライブ配信中の動画を実音声として使う
      let liveVid = "dQw4w9WgXcQ";
      try {
        const lc = await fetch(`http://127.0.0.1:${APP_PORT}/api/live-check`).then(r => r.json());
        const live = (lc.items ?? []).find(i => i.kind === "youtube" && i.live === true && i.videoId);
        if (live) liveVid = live.videoId;
      } catch { }
      const win = createWindow("probefree", { throttle: false });
      // 実行中にユーザーのクリックを奪わないようにする。画面外へ移すと
      // コンポジッタが止まって rAF(pushLayout)が流れないため、画面内のまま
      // マウスイベントを透過させる。throttle=false は他窓の下に隠れたときの保険
      win.setIgnoreMouseEvents(true);
      const seed = `(() => {
        localStorage.setItem("multiview.probefree.slots.v2", JSON.stringify([
          { id: "probe-a", kind: "youtube", videoId: "${liveVid}", audio: { volume: 100, listen: false }, rect: { x: 40, y: 40, w: 640, h: 394 } },
          { id: "probe-b", kind: "twitch", channel: "shirone", audio: { volume: 100, listen: false }, rect: { x: 720, y: 40, w: 640, h: 394 } },
        ]));
        localStorage.setItem("multiview.probefree.freelayout", "1");
        localStorage.setItem("multiview.probefree.captions", "off");
        localStorage.setItem("multiview.debug", "1"); // 字幕テストは決定論的に ON する
      })()`;
      win.webContents.once("did-finish-load", async () => {
        try {
          await win.webContents.executeJavaScript(seed);
          win.webContents.reload();
          await new Promise(r => setTimeout(r, 4500));
          const m = managerFor(win);
          const dump = (mm) => JSON.stringify([...mm.views.keys()].map(id => {
            const id2 = mm.lastList.find(x => x.id === id);
            return { id, w: id2?.rect.width, h: id2?.rect.height };
          }));
          console.log(`probe-free: views=${m.views.size} rects=${dump(m)}`);
          // 既定ウィンドウは起動時スキャンでライブ中の監視対象を自動オープンする(窓2はしない)
          {
            const defWin = wins.get("default");
            const defViews = defWin && !defWin.isDestroyed() ? managerFor(defWin).views.size : -1;
            const defAuto = await win.webContents.executeJavaScript(`localStorage.getItem("multiview.default.autoOpen")`);
            console.log(`probe-free: default-window boot-open views=${defViews} autoOpen=${defAuto} (autoOpen が on なら≈7 が期待)`);
          }
          const drag = await win.webContents.executeJavaScript(`(async () => {
            const rootEl = document.querySelector('.slot[data-id="probe-a"]');
            const bar = rootEl?.querySelector(".slot-bar");
            if (!bar) return "bar-missing";
            const mk = (t, x, y) => new PointerEvent(t, { pointerId: 7, clientX: x, clientY: y, bubbles: true, button: 0 });
            bar.dispatchEvent(mk("pointerdown", 100, 100));
            return "down";
          })()`);
          await new Promise(r => setTimeout(r, 350));
          const midList = managerFor(win).lastList.map(i => ({ id: i.id, hide: !!i.hide }));
          await win.webContents.executeJavaScript(`(async () => {
            const rootEl = document.querySelector('.slot[data-id="probe-a"]');
            const mk = (t, x, y) => new PointerEvent(t, { pointerId: 7, clientX: x, clientY: y, bubbles: true, button: 0 });
            rootEl.dispatchEvent(mk("pointermove", 160, 140));
            rootEl.dispatchEvent(mk("pointermove", 220, 180));
            await new Promise(r => setTimeout(r, 100));
            rootEl.dispatchEvent(mk("pointerup", 220, 180));
          })()`);
          await new Promise(r => setTimeout(r, 450));
          const dragResult = await win.webContents.executeJavaScript(`(async () => {
            const rootEl = document.querySelector('.slot[data-id="probe-a"]');
            return JSON.stringify({
              left: rootEl.style.left, top: rootEl.style.top,
              saved: JSON.parse(localStorage.getItem("multiview.probefree.slots.v2"))[0].rect,
            });
          })()`);
          console.log("probe-free: drag:", dragResult);
          console.log(`probe-free: during drag hide flags=${JSON.stringify(midList)} (掴んだprobe-aだけfalseが期待)`);
          const afterList = managerFor(win).lastList.map(i => ({ id: i.id, hide: !!i.hide }));
          console.log(`probe-free: after drag hide flags=${JSON.stringify(afterList)} (全てfalseが期待)`);
          // 画面端スナップ: 左端までドラッグ→プレビュー出現→ドロップで半分幅に吸い付く
          const snap = await win.webContents.executeJavaScript(`(async () => {
            const rootEl = document.querySelector('.slot[data-id="probe-a"]');
            const bar = rootEl.querySelector(".slot-bar");
            const mk = (t, x, y) => new PointerEvent(t, { pointerId: 9, clientX: x, clientY: y, bubbles: true, button: 0 });
            bar.dispatchEvent(mk("pointerdown", 300, 300));
            await new Promise(r => setTimeout(r, 80));
            rootEl.dispatchEvent(mk("pointermove", 200, 320));
            await new Promise(r => setTimeout(r, 80));
            rootEl.dispatchEvent(mk("pointermove", 4, 340));
            await new Promise(r => setTimeout(r, 80));
            const previewShown = !!document.getElementById("snap-preview");
            rootEl.dispatchEvent(mk("pointerup", 4, 340));
            await new Promise(r => setTimeout(r, 150));
            return JSON.stringify({
              previewShown,
              previewGone: !document.getElementById("snap-preview"),
              rect: JSON.parse(localStorage.getItem("multiview.probefree.slots.v2"))[0].rect,
            });
          })()`);
          console.log("probe-free: snap(left):", snap, "(previewShown=true・rect.x≈16・rect.w≈半幅が期待)");
          // 角スナップ: 右下角 → 1/4
          const snapCorner = await win.webContents.executeJavaScript(`(async () => {
            const rootEl = document.querySelector('.slot[data-id="probe-a"]');
            const bar = rootEl.querySelector(".slot-bar");
            const mk = (t, x, y) => new PointerEvent(t, { pointerId: 10, clientX: x, clientY: y, bubbles: true, button: 0 });
            bar.dispatchEvent(mk("pointerdown", 300, 300));
            await new Promise(r => setTimeout(r, 80));
            rootEl.dispatchEvent(mk("pointermove", window.innerWidth - 200, window.innerHeight - 200));
            await new Promise(r => setTimeout(r, 80));
            rootEl.dispatchEvent(mk("pointermove", window.innerWidth - 3, window.innerHeight - 3));
            await new Promise(r => setTimeout(r, 80));
            const previewShown = !!document.getElementById("snap-preview");
            rootEl.dispatchEvent(mk("pointerup", window.innerWidth - 3, window.innerHeight - 3));
            await new Promise(r => setTimeout(r, 150));
            const halfW = Math.round((window.innerWidth - 32 - 12) / 2);
            const halfH = Math.round((window.innerHeight - 16 - 60 - 12) / 2); // ツールバー52+8 を想定
            const r = JSON.parse(localStorage.getItem("multiview.probefree.slots.v2"))[0].rect;
            return JSON.stringify({ previewShown, r, halfW, halfH });
          })()`);
          console.log("probe-free: snap(corner br):", snapCorner, "(previewShown=true・r.w==halfW・r.h==halfH が期待)");
          // 動画クリック=前面化: probe-b のビュー内で mousedown を流す
          const viewB = managerFor(win).views.get("probe-b");
          await viewB?.webContents.executeJavaScript(`window.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }))`).catch(() => { });
          await new Promise(r => setTimeout(r, 400));
          const zB = await win.webContents.executeJavaScript(`document.querySelector('.slot[data-id="probe-b"]')?.style.zIndex ?? ""`);
          console.log(`probe-free: click-to-front z(probe-b)=${zB} (1以上が期待)`);
          const raised = await win.webContents.executeJavaScript(
            `window.multiview.raiseView("probe-b").then(() => "raise-ok").catch(e => "raise-err:" + e.message)`);
          console.log("probe-free:", raised);
          // ⇥移動メニュー: 表示中はビューが隠れる(HTML メニューが動画の下に沈む対策)
          await win.webContents.executeJavaScript(`(async () => {
            document.querySelector('.slot[data-id="probe-a"] .slot-move').dispatchEvent(new MouseEvent("click", { bubbles: true }));
            await new Promise(r => setTimeout(r, 300));
            return true;
          })()`);
          const visOpen = [...managerFor(win).views.values()].map(v => { try { return v.getVisible(); } catch { return "?"; } });
          const menuInfo = await win.webContents.executeJavaScript(`(() => {
            const candidates = [...document.querySelectorAll("#move-menu .btn")].map(b => b.textContent);
            document.querySelector('.slot[data-id="probe-a"] .slot-move').dispatchEvent(new MouseEvent("click", { bubbles: true }));
            return JSON.stringify(candidates);
          })()`);
          await new Promise(r => setTimeout(r, 300));
          const visClosed = [...managerFor(win).views.values()].map(v => { try { return v.getVisible(); } catch { return "?"; } });
          console.log(`probe-free: move-menu candidates=${menuInfo} visible(open)=${JSON.stringify(visOpen)} visible(closed)=${JSON.stringify(visClosed)} (open時false・closed時true が期待)`);
          // Twitch コメント=本家ポップアップチャットを読むか
          await win.webContents.executeJavaScript(`window.multiview.chatSubscribe("probe-a", { kind: "twitch", channel: "kenki521" })`);
          await new Promise(r => setTimeout(r, 1200));
          const cv = managerFor(win).chatViews?.get("probe-a");
          const chatUrl = cv && !cv.webContents.isDestroyed() ? cv.webContents.getURL() : "(none)";
          console.log(`probe-free: chat url=${chatUrl.slice(0, 90)} (twitch.tv/popout/kenki521/chat が期待)`);
          await win.webContents.executeJavaScript(`window.multiview.chatUnsubscribe("probe-a")`);
          // アーカイブパネル: 自動展開されていないチャンネルのヘッダも押せるか
          const archTest = await win.webContents.executeJavaScript(`(async () => {
            document.getElementById("archive-btn").click();
            await new Promise(r => setTimeout(r, 3500)); // render + 一覧取得
            const heads = [...document.querySelectorAll(".arch-channel")];
            const target = heads[1];
            if (!target) { document.getElementById("archive-close").click(); return JSON.stringify({ heads: 0 }); }
            const idx = heads.indexOf(target);
            const bodies = [...document.querySelectorAll(".arch-videos")];
            bodies[idx].replaceChildren(); // 未取得状態を作ってから押す
            target.click();
            await new Promise(r => setTimeout(r, 4000));
            const after = bodies[idx].children.length;
            document.getElementById("archive-close").click();
            return JSON.stringify({ heads: heads.length, after });
          })()`);
          console.log(`probe-free: archive-panel: ${archTest} (heads=7・クリア後クリックで after≥1=リスナーが効いている が期待)`);
          // 字幕: フルチェーン(ライブ配信の実音声 → whisper → ビュー内字幕)
          await win.webContents.executeJavaScript(`(async () => {
            document.getElementById("captions-btn").click();
            return true;
          })()`);
          console.log(`probe-free: captions: 実音声で 30 秒待機(チャンク→文字起こし→表示)…`);
          await new Promise(r => setTimeout(r, 30000));
          const capView = managerFor(win).views.get("probe-a");
          const capRead = capView && !capView.webContents.isDestroyed()
            ? await Promise.race([
                capView.webContents.executeJavaScript(`(() => { const el = document.querySelector(".mv-caption"); return JSON.stringify({ hidden: el.hidden, text: (el.textContent || "").slice(0, 60) }); })()`),
                new Promise(r => setTimeout(() => r('"timeout"'), 3000)),
              ]).catch((e) => "(err " + e.message + ")")
            : "(no-view)";
          console.log(`probe-free: captions-e2e: ${capRead} (実音声の文字起こしが入っていれば成功)`);
          // デバッグ: サーバの状態と 9178 の応答性
          const srvInfo = { pid: captionSrv?.pid ?? null, exitCode: captionSrv?.exitCode ?? null, killed: captionSrv?.killed ?? null };
          let probeHttp = "no-response";
          try {
            probeHttp = await Promise.race([
              fetch(`http://127.0.0.1:${CAPTION_PORT}/`).then(x => "HTTP " + x.status),
              new Promise(r => setTimeout(() => r("hang(3s)"), 3000)),
            ]);
          } catch { probeHttp = "refused"; }
          console.log(`probe-free: caption-server: ${JSON.stringify(srvInfo)} 9178=${probeHttp}`);
          await win.webContents.executeJavaScript(`document.getElementById("captions-btn").click()`);
          // ── 別ウィンドウ(+ウィンドウ相当)でも自由配置が働くか ──
          const nw = await win.webContents.executeJavaScript(`window.multiview.newWindow()`);
          await new Promise(r => setTimeout(r, 1200));
          const win2 = wins.get(nw.profile);
          win2?.setIgnoreMouseEvents(true);
          const prof = nw.profile;
          await win2.webContents.executeJavaScript(`(() => {
            localStorage.setItem("multiview.${prof}.slots.v2", JSON.stringify([
              { id: "probe-w2", kind: "youtube", videoId: "dQw4w9WgXcQ", audio: { volume: 100, listen: false }, rect: { x: 100, y: 100, w: 500, h: 316 } },
            ]));
            localStorage.setItem("multiview.${prof}.freelayout", "1");
          })()`);
          win2.webContents.reload();
          await new Promise(r => setTimeout(r, 4500));
          const w2m = managerFor(win2);
          const w2 = await win2.webContents.executeJavaScript(`(async () => {
            const rootEl = document.querySelector('.slot[data-id="probe-w2"]');
            if (!rootEl) return JSON.stringify({ error: "slot-missing", freeMode: document.getElementById("grid").classList.contains("free") });
            const bar = rootEl.querySelector(".slot-bar");
            const mk = (t, x, y) => new PointerEvent(t, { pointerId: 12, clientX: x, clientY: y, bubbles: true, button: 0 });
            bar.dispatchEvent(mk("pointerdown", 200, 200));
            await new Promise(r => setTimeout(r, 80));
            rootEl.dispatchEvent(mk("pointermove", 260, 240));
            await new Promise(r => setTimeout(r, 80));
            rootEl.dispatchEvent(mk("pointermove", 4, 260));
            await new Promise(r => setTimeout(r, 80));
            const previewShown = !!document.getElementById("snap-preview");
            rootEl.dispatchEvent(mk("pointerup", 4, 260));
            await new Promise(r => setTimeout(r, 150));
            return JSON.stringify({
              previewShown,
              left: rootEl.style.left, top: rootEl.style.top, w: rootEl.style.width,
              saved: JSON.parse(localStorage.getItem("multiview.${prof}.slots.v2"))[0].rect,
            });
          })()`);
          console.log(`probe-free: window2(p=${prof}) views=${w2m.views.size} drag+snap:`, w2,
            "(views=1・left=16・w≈半幅が期待)");
          // 窓2でも ⇥メニュー表示中にビューが隠れるか(窓1と同じ挙動か)
          await win2.webContents.executeJavaScript(`(async () => {
            document.querySelector('.slot[data-id="probe-w2"] .slot-move').dispatchEvent(new MouseEvent("click", { bubbles: true }));
            await new Promise(r => setTimeout(r, 300));
            return true;
          })()`);
          const w2visOpen = [...w2m.views.values()].map(v => { try { return v.getVisible(); } catch { return "?"; } });
          const w2menuShown = await win2.webContents.executeJavaScript(`(() => {
            const shown = !!document.getElementById("move-menu");
            document.querySelector('.slot[data-id="probe-w2"] .slot-move').dispatchEvent(new MouseEvent("click", { bubbles: true }));
            return shown;
          })()`);
          await new Promise(r => setTimeout(r, 300));
          const w2visClosed = [...w2m.views.values()].map(v => { try { return v.getVisible(); } catch { return "?"; } });
          console.log(`probe-free: window2 move-menu shown=${w2menuShown} visible(open)=${JSON.stringify(w2visOpen)} visible(closed)=${JSON.stringify(w2visClosed)} (shown=true・open時false が期待)`);
          // ── ⇥移動(moveSlotTo と同じ手順: 移動先キーへ書き込み→reloadProfile)──
          // 既に開いている窓への移動で即反映されること+画面外矩形の丸めも確認
          await win.webContents.executeJavaScript(`(async () => {
            localStorage.setItem("multiview.${prof}.slots.v2", JSON.stringify([
              { id: "probe-moved", kind: "youtube", videoId: "jNQXAC9IVRw", audio: { volume: 100, listen: false }, rect: { x: 3000, y: 100, w: 500, h: 316 } },
            ]));
            await window.multiview.reloadProfile("${prof}");
            return true;
          })()`);
          await new Promise(r => setTimeout(r, 4500));
          const moved = await win2.webContents.executeJavaScript(`(() => {
            const el = document.querySelector('.slot[data-id="probe-moved"]');
            return JSON.stringify({ found: !!el, left: el?.style.left ?? null, w: el?.style.width ?? null });
          })()`);
          console.log(`probe-free: move→window2: ${moved} views=${managerFor(win2).views.size} (found=true・left≈748px[丸め]・views=1 が期待)`);
          await win2.webContents.executeJavaScript(`(() => {
            localStorage.removeItem("multiview.${prof}.slots.v2");
            localStorage.removeItem("multiview.${prof}.freelayout");
          })()`);
          win2?.close();
          await win.webContents.executeJavaScript(`(() => {
            localStorage.removeItem("multiview.probefree.slots.v2");
            localStorage.removeItem("multiview.probefree.freelayout");
          })()`);
        } catch (e) {
          console.error("probe-free error:", e.message);
        }
        app.exit(0);
      });
    }

  // デバッグ用: --probe-tc で「字幕ONが Twitch 再生を止めるか」を計測して終了
  // (ライブチャンネルは環境変数 TWITCH_CHANNEL で指定・既定 fps_shaka)
  if (argv.includes("--probe-tc")) {
    const live = process.env.TWITCH_CHANNEL || "fps_shaka";
    const win = createWindow("probefree", { throttle: false });
    win.setIgnoreMouseEvents(true);
    const seed = `(() => {
      localStorage.setItem("multiview.probefree.slots.v2", JSON.stringify([
        { id: "tc-1", kind: "twitch", channel: "${live}", audio: { volume: 100, listen: false }, rect: { x: 40, y: 40, w: 700, h: 430 } },
      ]));
      localStorage.setItem("multiview.probefree.freelayout", "0");
      localStorage.setItem("multiview.probefree.captions", "off");
    })()`;
    win.webContents.once("did-finish-load", async () => {
      try {
        await win.webContents.executeJavaScript(seed);
        win.webContents.reload();
        // ビューが出来るまで待つ(最大 20 秒)
        let view = null;
        for (let i = 0; i < 40 && !view; i++) {
          view = managerFor(win).views.get("tc-1");
          if (!view) await new Promise(r => setTimeout(r, 500));
        }
        if (!view) throw new Error("view not created");
        await new Promise(r => setTimeout(r, 4000)); // ストリームの描画開始待ち
        const videoState = async () => {
          for (const f of view.webContents.mainFrame.framesInSubtree) {
            if (!/twitch\.tv/.test(f.url)) continue;
            try {
              return await Promise.race([
                f.executeJavaScript(`(() => {
                  const v = document.querySelector("video");
                  return v ? JSON.stringify({ t: Math.round(v.currentTime * 10) / 10, paused: v.paused, rs: v.readyState, w: v.videoWidth }) : "no-video";
                })()`),
                new Promise(r => setTimeout(() => r("timeout"), 3000)),
              ]);
            } catch { }
          }
          return "no-frame";
        };
        // フェーズ1: 字幕 OFF
        const a1 = await videoState();
        await new Promise(r => setTimeout(r, 12000));
        const a2 = await videoState();
        // フェーズ2: 字幕 ON(サーバ起動スパイクを切り分けるため、ON後まず20秒待つ)
        await win.webContents.executeJavaScript(`document.getElementById("captions-btn").click()`);
        console.log(`probe-tc: 字幕ON(サーバ起動ウォームアップ 20 秒待ち)…`);
        await new Promise(r => setTimeout(r, 20000));
        const b1 = await videoState();
        await new Promise(r => setTimeout(r, 12000));
        const b2 = await videoState();
        const delta = (x, y) => {
          try {
            const p = JSON.parse(x), q = JSON.parse(y);
            return (Math.round((q.t - p.t) * 10) / 10) + "s (paused=" + q.paused + " rs=" + q.rs + ")";
          } catch { return x + "→" + y; }
        };
        console.log(`probe-tc: 字幕OFF 12秒間の進行: ${delta(a1, a2)} [${a1}→${a2}]`);
        console.log(`probe-tc: 字幕ON  12秒間の進行: ${delta(b1, b2)} [${b1}→${b2}]`);
        await win.webContents.executeJavaScript(`document.getElementById("captions-btn").click()`);
      } catch (e) {
        console.error("probe-tc error:", e.message);
      }
      app.exit(0);
    });
  }

    // デバッグ用: --probe-auto で「ミュート窓の実流が分析に届くか」を2窓で実測して終了
    if (argv.includes("--probe-auto")) {
      const win = [...wins.values()][0];
      win.webContents.once("did-finish-load", async () => {
        try {
          await new Promise(r => setTimeout(r, 1500));
          await win.webContents.executeJavaScript(
            `localStorage.setItem("multiview.default.slots.v2", "[]"); localStorage.setItem("multiview.default.autoListen", "on"); localStorage.setItem("multiview.default.autoOpen", "off"); location.reload();`);
          await new Promise(r => setTimeout(r, 2500));
          // 2 窓とも zoo 動画(19 秒・音あり)
          await win.webContents.executeJavaScript(`(() => {
            const d = (src) => window.dispatchEvent(new CustomEvent("multiview:open-live", { detail: { source: src } }));
            d({ kind: "youtube", videoId: "jNQXAC9IVRw" });
            d({ kind: "youtube", videoId: "jNQXAC9IVRw" });
          })()`);
          await new Promise(r => setTimeout(r, 4000));
          const m = managerFor(win);
          const views = [...m.views.values()];
          // 窓 A: exclusive listen でミュート解除(音が出る状態)
          await win.webContents.executeJavaScript(`(() => {
            [...document.querySelectorAll(".slot")][0].querySelector(".slot-listen").click();
          })()`);
          // 窓 B: ミュートのまま、動画をループ再生にして終わらないようにする
          if (views[1]) {
            await views[1].webContents.executeJavaScript(`(() => {
              const f = document.getElementById("p");
              f.src = "https://www.youtube-nocookie.com/embed/jNQXAC9IVRw?autoplay=1&loop=1&playlist=jNQXAC9IVRw&rel=0&enablejsapi=1&origin=" + location.origin;
              const kick = () => {
                f.contentWindow.postMessage(JSON.stringify({ event: "listening", id: 1, channel: "widget" }), "*");
                for (const func of ["unMute", "playVideo"]) {
                  f.contentWindow.postMessage(JSON.stringify({ event: "command", func, args: [] }), "*");
                }
              };
              f.addEventListener("load", () => { setTimeout(kick, 1500); setTimeout(kick, 4000); });
            })()`);
          }
          // 再生開始と分析の安定を待つ
          await new Promise(r => setTimeout(r, 12000));
          const d1 = await win.webContents.executeJavaScript(`JSON.stringify(window.__mvDebug?.() ?? null)`);
          console.log(`probe-auto: ミュート解除窓(A)+ミュート窓(B・ループ再生)の分析レベル: ${d1}`);
          console.log(`probe-auto: 期待=両方のレベルが上がる(ミュート窓の実流も分析に届く)`);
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

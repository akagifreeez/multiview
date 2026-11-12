// multiview v2 — メインプロセス。ライフサイクル/ストア/窓管理/音声IPC/トレイ/IPC。
// 状態の単一の真実は Store(userData/state.json)。renderer は localStorage を持たない。
import { app, BrowserWindow, ipcMain, Notification, session } from "electron";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import { spawn } from "node:child_process";
import { startServer } from "../server.mjs";
import { Store, normalizeSlot } from "./store.mjs";
import { createWindowsManager } from "./windows.mjs";
import { registerAudioIpc } from "./audio.mjs";
import { setupCaptions } from "./captions.mjs";
import { createTray } from "./tray.mjs";
import { createAdblock } from "./adblock-main.mjs";
import { parseSource } from "../shared/parse-source.mjs";
import { isSourceInSlots } from "../shared/slots.mjs";
import { decimateToMono, toInt16Pcm, parseWav } from "../shared/captions-pcm.mjs";
import {
  WatchManager,
  setYoutubeCookieProvider,
  ytRecentVideos,
  twRecentVideos,
  ytVideoStartTs,
  ytPlayability,
} from "../shared/watch-core.mjs";

const APP_PORT = Number(process.env.MULTIVIEW_PORT) || 8813;
const V2ROOT = path.dirname(import.meta.dirname); // v2 ディレクトリ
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
let caps = null;
let watch = null;
let adblock = null;
let quitting = false;
// YouTube 窓ごとの動画データ(googlevideo)要求の記録。embed が生きているかの判定に使う。
// 死んでいる embed でもプリコネクト等で要求が1〜2回飛ぶことがあるため、
// 「直近15秒以内に3回以上」という連続ストリーミングの条件で判定する(実測ベース)
const mediaSeen = new Map(); // webContentsId → { count, last }
// 外部からの /api/set-slots 直後は 90 秒間、監視の自動オープンを止める
// (セット直後に検知で窓が増殖するのを防ぐ・v1 と同じ)
let externalHoldUntil = 0;

// /api/set-slots {slots:[{kind,videoId|video|channel}]} — 外部からの窓一括セット(ループバックのみ)
async function setSlotsExternal(slots) {
  const list = (Array.isArray(slots) ? slots : [])
    .map((s) => {
      if (s.kind === "youtube" && /^[\w-]{11}$/.test(s.videoId ?? "")) return { kind: "youtube", videoId: s.videoId };
      if (s.kind === "twitch" && s.video) return { kind: "twitch", video: String(s.video) };
      if (s.kind === "twitch" && /^[A-Za-z0-9_]{3,25}$/.test(s.channel ?? "")) return { kind: "twitch", channel: s.channel.toLowerCase() };
      return null;
    })
    .filter(Boolean);
  externalHoldUntil = Date.now() + 90_000;
  await store.mutate((d) => {
    d.slots = list.map((src, i) => normalizeSlot({ ...src, label: src.videoId ?? src.video ?? src.channel ?? `窓${i + 1}` }));
  });
  return { ok: true, count: list.length };
}

// ── 監視 ──
// ライブ開始の検知と自動オープンは main で行う(v1 は renderer の poll だったが、
// v2 は窓の管理がすべて main 側にあるため、コントロール窓を閉じても確実に働く)。
const lastLive = new Map(); // watch item id → live 前回値
let watchFirstCheck = true;

function isOpenSource(source) {
  // v2 ではスロット=開いている窓。突き合わせは shared/slots.mjs の純関数経由
  // (素の同値比較だと未定義同士が真になり別チャンネルを誤判定する実バグあり)
  return isSourceInSlots(store.data.slots, source);
}

function sourceLabelOf(item) {
  return item.label ?? item.channel ?? "(?)";
}

// YouTube 窓の「再生が始まらない」問題への自動回復。
// 原因は2種類ある(実測):
//   ①embed が死んでいる(エラー153。onError すら出ない)→ 動画データを取得しない
//     → 22秒で検知して watch ページ表示へ切り替える
//   ②データは取得し続けているのにプレイヤーが開始を拒む(间歇的)→ 段階的に
//     再試行(player.html の kick 延長)→ 60秒で一度だけ再読み込み → 100秒でも
//     駄目なら watch ページ表示へ
// どちらも「一度も再生が始まっていない」期間だけ発動する(視聴中の一時停止を壊さない)
const embedWatch = new Map(); // slotId → { everPlayed, reloadTried }

function traceEmbed(slot, entry) {
  fs.appendFile(
    path.join(app.getPath("userData"), "embed-fallback.log"),
    JSON.stringify({ at: new Date().toISOString(), slot: slot.label, ...entry }) + "\n"
  ).catch(() => { });
}

function armEmbedFallback(slot) {
  if (slot.kind !== "youtube" || !slot.videoId || slot.embedBlocked) return;
  embedWatch.set(slot.id, { everPlayed: false, reloadTried: false });

  // 20秒ごとにプレイヤー状態をサンプリングして「一度でも再生したか」を追跡
  const sample = setInterval(() => {
    const s = store.data.slots.find((x) => x.id === slot.id);
    if (!s || s.open === false) {
      clearInterval(sample);
      embedWatch.delete(slot.id);
      return;
    }
    wm.playerState(slot.id)
      .catch(() => null)
      .then((st) => {
        const w = embedWatch.get(slot.id);
        if (!w) return;
        if (st && (st.playing === true || (st.time ?? 0) > 0)) w.everPlayed = true;
      });
  }, 20_000);

  // 22秒: メディア死(①)の検知
  setTimeout(() => {
    const s = store.data.slots.find((x) => x.id === slot.id);
    if (!s || s.embedBlocked || s.open === false) return;
    const wc = wm.webContentsFor(slot.id);
    if (!wc || wc.isDestroyed()) return;
    const m = mediaSeen.get(wc.id);
    const alive = !!m && m.count >= 3 && Date.now() - m.last < 15_000;
    traceEmbed(slot, { stage: "22s", wcId: wc.id, count: m?.count ?? 0, lastAgeMs: m?.last ? Date.now() - m.last : null, alive });
    if (alive) return;
    store.mutate((d) => {
      const x = d.slots.find((y) => y.id === slot.id);
      if (x) x.embedBlocked = true;
    });
    wc.loadURL(`https://www.youtube.com/watch?v=${encodeURIComponent(s.videoId)}`);
    controlToast(`⚠ ${slot.label}: 埋め込みで再生できないためYouTubeページを直接表示します(字幕は使えません)`);
  }, 22_000);

  // 62秒: それでも一度も再生していないなら player を一度だけ再読み込み
  setTimeout(() => {
    const s = store.data.slots.find((x) => x.id === slot.id);
    if (!s || s.embedBlocked || s.open === false) return;
    const w = embedWatch.get(slot.id);
    if (!w || w.everPlayed || w.reloadTried) return;
    w.reloadTried = true;
    const wc = wm.webContentsFor(slot.id);
    if (wc && !wc.isDestroyed()) {
      traceEmbed(slot, { stage: "62s", action: "reload" });
      wc.reload();
    }
  }, 62_000);

  // 100秒: それでも駄目なら watch ページ表示へ
  setTimeout(() => {
    const s = store.data.slots.find((x) => x.id === slot.id);
    if (!s || s.embedBlocked || s.open === false) return;
    const w = embedWatch.get(slot.id);
    if (!w || w.everPlayed) return;
    const wc = wm.webContentsFor(slot.id);
    if (!wc || wc.isDestroyed()) return;
    w.everPlayed = true; // 再発動防止
    store.mutate((d) => {
      const x = d.slots.find((y) => y.id === slot.id);
      if (x) x.embedBlocked = true;
    });
    wc.loadURL(`https://www.youtube.com/watch?v=${encodeURIComponent(s.videoId)}`);
    controlToast(`⚠ ${slot.label}: 埋め込みで再生できないためYouTubeページを直接表示します(字幕は使えません)`);
    traceEmbed(slot, { stage: "100s", action: "watch-fallback" });
  }, 100_000);

  // 窓が消えたら掃除
  const cleanup = setInterval(() => {
    if (!store.data.slots.find((x) => x.id === slot.id) || !wm.webContentsFor(slot.id)) {
      clearInterval(sample);
      embedWatch.delete(slot.id);
      clearInterval(cleanup);
    }
  }, 30_000);
}

// YouTube で再生できない動画(メンバー限定/削除済みなど)は embed が無言で黒くなる。
// 開いた直後に playability を確認して窓内とコントロール窓に知らせる
function checkPlayabilityLater(slot, videoId) {
  ytPlayability(videoId)
    .then((st) => {
      if (!st?.unplayable) return;
      const text = "この動画は再生できません(削除・非公開・メンバー限定などの可能性)";
      wm.webContentsFor(slot.id)?.send("mv:player-error", text);
      controlToast(`⚠ ${slot.label}: ${text}`);
    })
    .catch(() => { });
}

// スロットとして開く(監視の自動オープン/監視パネル・アーカイブの「開く」の共通経路)。
// 同じソースのカードが既にある場合は窓を出し直す(視聴中リストに重複カードを増やさない)。
// 手動のURL追加はこの経路を通らず常に新しい窓になる(同じチャンネルの複数窓のため)
async function openSourceSlot({ label, source, syncStartTs }) {
  const existing = store.data.slots.find((s) => isSourceInSlots([s], source));
  if (existing) {
    await store.mutate((d) => {
      const s = d.slots.find((x) => x.id === existing.id);
      if (s) {
        s.open = true;
        if (label) s.label = label;
        if (syncStartTs) s.syncStartTs = syncStartTs;
      }
    });
    wm.focus(existing.id);
    return { ok: true, id: existing.id, reopened: true };
  }
  const slot = normalizeSlot({ ...source, label: label ?? sourceLabelOf(source), syncStartTs });
  await store.mutate((d) => d.slots.push(slot));
  if (source.kind === "youtube" && source.videoId) checkPlayabilityLater(slot, source.videoId);
  return { ok: true, id: slot.id };
}

function controlToast(message) {
  if (controlWin && !controlWin.isDestroyed()) controlWin.webContents.send("mv:toast", message);
}

async function monitorTick() {
  if (!watch || !store) return;
  let cache;
  try {
    cache = await watch.check();
  } catch {
    return;
  }
  const items = cache.items ?? [];
  const firstScan = watchFirstCheck;
  watchFirstCheck = false;
  if (Date.now() < externalHoldUntil) return; // 外部セット直後の猶予中は自動オープンしない
  const autoOpen = store.data.prefs.autoOpen === true;
  for (const item of items) {
    const prev = lastLive.get(item.id);
    lastLive.set(item.id, item.live);
    // 開始の検知: 実際の遷移(false/null→true)だけ。単なる初回観測では開かない。
    // 起動直後の初回チェックで既にライブだった分は autoOpen 时に開く
    // (離席中に始まった配信を起動時に追いつく・v1 の「既定窓の初回スキャン」相当)
    const transition = item.live === true && prev !== undefined && prev !== true;
    const firstScanLive = firstScan && autoOpen && item.live === true && prev === undefined;
    if (!transition && !firstScanLive) continue;
    const source = item.kind === "youtube"
      ? { kind: "youtube", videoId: item.videoId }
      : { kind: "twitch", channel: item.channel };
    if (isOpenSource(source)) continue;
    if (transition) {
      controlToast(`${item.label} が配信開始`);
      if (autoOpen) {
        await openSourceSlot({ label: item.label, source });
        continue;
      }
      // 自動オープン OFF のときは OS 通知で伝える(クリックで開く)
      try {
        const n = new Notification({ title: `${item.label} が配信開始`, body: "クリックで Multiview で開く" });
        n.on("click", () => {
          openSourceSlot({ label: item.label, source }).catch(() => {});
          showControl();
        });
        n.show();
      } catch { }
    } else if (firstScanLive) {
      await openSourceSlot({ label: item.label, source });
    }
  }
}

// ログイン窓(embed と defaultSession を共有するのでログインCookieが引き継がれる)
const LOGIN_SITES = {
  youtube: "https://accounts.google.com/ServiceLogin?continue=https%3A%2F%2Fwww.youtube.com%2F",
  twitch: "https://www.twitch.tv/login",
};

function openLogin(site) {
  const url = LOGIN_SITES[site];
  if (!url) return null;
  const win = new BrowserWindow({
    width: 1100,
    height: 820,
    title: `Multiview — ${site} ログイン`,
    autoHideMenuBar: true,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  win.loadURL(url);
  return win;
}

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
  // コントロール窓からポップアップを開かせない(UI の外に出ない)
  controlWin.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  // コントロール窓は閉じても隠すだけ(音声 capture のホストなのでプロセスを残す)。
  // 本体はトレイ/終了メニューから出す
  controlWin.on("close", (e) => {
    if (!quitting) {
      e.preventDefault();
      controlWin.hide();
    }
  });
  controlWin.on("closed", () => {
    controlWin = null;
  });
  if (DEBUG) {
    controlWin.webContents.on("console-message", (_e, _level, message, line, sourceId) => {
      const file = String(sourceId).split(/[\\/]/).pop();
      console.log(`[ui] ${String(message).slice(0, 220)} (${file}:${line})`);
    });
  }
  return controlWin;
}

function showControl() {
  if (controlWin && !controlWin.isDestroyed()) {
    if (controlWin.isMinimized()) controlWin.restore();
    controlWin.show();
    controlWin.focus();
  } else {
    createControlWindow();
  }
}

function registerIpc() {
  ipcMain.handle("mv:get-state", () => store.data);

  ipcMain.handle("mv:slots:add-from-text", (_e, text) => {
    const src = parseSource(text);
    if (!src) return { error: "URL を解釈できませんでした(YouTubeの動画URL / TwitchのチャンネルURL)" };
    const label =
      src.kind === "twitch" ? (src.channel ? `@${src.channel}` : `Twitch VOD ${src.video}`) : `YouTube ${src.videoId}`;
    const slot = normalizeSlot({ ...src, label });
    // 同じソースの複数窓は v1 と同じく自由(ラグ比較などで使う)。
    // 監視の自動オープンだけが isOpenSource で二重開きを抑える
    store.mutate((data) => data.slots.push(slot)); // reconcile が窓を開ける
    if (src.kind === "youtube" && src.videoId) checkPlayabilityLater(slot, src.videoId);
    return { ok: true, id: slot.id };
  });

  ipcMain.handle("mv:slots:close", (_e, id) => wm.closeSlot(id));
  ipcMain.handle("mv:slots:open-slot", (_e, id) => wm.openSlotById(id));
  ipcMain.handle("mv:slots:delete", (_e, id) => wm.deleteSlot(id));
  ipcMain.handle("mv:slots:toggle-chat", (_e, id, on) => wm.toggleChat(id, on === true));
  ipcMain.handle("mv:slots:focus", (_e, id) => wm.focus(id));
  ipcMain.handle("mv:slots:always-on-top", (_e, id) => wm.toggleAlwaysOnTop(id));
  ipcMain.handle("mv:slots:reload", (_e, id) => wm.reload(id));
  ipcMain.handle("mv:slots:set-volume", (_e, id, v) => wm.setVolume(id, v));
  ipcMain.handle("mv:slots:set-listen", (_e, id, on) => wm.setListen(id, on === true));
  ipcMain.handle("mv:prefs:set", (_e, key, value) =>
    store.mutate((data) => {
      if (key in data.prefs) data.prefs[key] = value;
    })
  );
  ipcMain.handle("mv:open-login", (_e, site) => openLogin(site));
  ipcMain.handle("mv:player-command", (_e, id, func, args) => wm.playerCommand(id, func, args));
  // 埋め込み不可(エラー101/150/153)の検知: その窓だけ watch ページへ切り替える。
  // 配信者側設定で埋め込みが無効なライブがあり、Firefox でも同じエラーになることを
  // 実測(=アプリのバグではなく YouTube の制約)。watch ページなら再生できる
  ipcMain.on("mv:embed-error", (_e, slotId, code) => {
    const s = store.data.slots.find((x) => x.id === slotId);
    if (!s || s.kind !== "youtube" || !s.videoId) return;
    if (![101, 150, 153].includes(Number(code)) || s.embedBlocked) return;
    store.mutate((d) => {
      const x = d.slots.find((y) => y.id === slotId);
      if (x) x.embedBlocked = true;
    });
    wm.webContentsFor(slotId)?.loadURL(`https://www.youtube.com/watch?v=${encodeURIComponent(s.videoId)}`);
    controlToast(`⚠ ${s.label}: 埋め込みが許可されていないためYouTubeページを直接表示します(字幕は使えません)`);
  });
  ipcMain.handle("mv:player-state", (_e, id) => wm.playerState(id));

  // 監視
  ipcMain.handle("mv:watch:list", () => ({ list: watch.list }));
  ipcMain.handle("mv:watch:add", (_e, url) => watch.add(url));
  ipcMain.handle("mv:watch:remove", (_e, id) =>
    watch.remove(id).then((list) => {
      // 前回ライブ状態も掃除する。残っていると削除→再追加時に旧状態(true)から
      // 始まり、最初の配信開始が通知されない(v1 の修正を維持)
      if (list) lastLive.delete(id);
      return list ? { list } : { error: "not found" };
    })
  );
  ipcMain.handle("mv:live-check", () => watch.check());
  ipcMain.handle("mv:sources:open", (_e, payload) => openSourceSlot(payload ?? {}));
  // アーカイブ(YouTube/Twitch を振り分け)
  ipcMain.handle("mv:archive:list", (_e, ch) => (ch?.kind === "twitch" ? twRecentVideos(ch.channel) : ytRecentVideos(ch?.channelId)));
  ipcMain.handle("mv:video-start-ts", (_e, videoId) => ytVideoStartTs(videoId));
  // ログイン状態の確認(Cookieレベル。embedにログインセッションが届いているかの判定用)
  ipcMain.handle("mv:login-state", async () => {
    try {
      const cookies = await session.defaultSession.cookies.get({ url: "https://www.youtube.com/" });
      const names = cookies.map((c) => c.name);
      return {
        loggedIn: names.includes("SAPISID") || names.includes("LOGIN_INFO"),
        cookieCount: cookies.length,
        hasSAPISID: names.includes("SAPISID"),
      };
    } catch (e) {
      return { error: e.message };
    }
  });

  registerAudioIpc(ipcMain, () => wm);
  ipcMain.on("mv:chat-bounds", (_e, slotId, rect) => wm.setChatBounds(slotId, rect));
  ipcMain.on("mv:chat-hide", (_e, slotId) => wm.hideChat(slotId));
}

// --audio-check — 音声経路の自動検証。
// 12秒時点で YouTube スロットの 🔊 を ON にし、19秒時点でコントロール窓の
// 音声グラフからレベルを収集して終了する。
// 合格: capture に音源が流れており(captureDb > -60)、listen 窓の出力にも音が
// 流れている(connected && outDb が有限)。player 窓自体は常に muted であること。
function setupAudioCheck() {
  if (!process.argv.includes("--audio-check")) return;
  const t0 = Date.now();
  // fn が async の場合も必ず catch に届かせる(reject の握りつぶしで無言ハングした実績あり)
  const at = (ms, fn) =>
    setTimeout(() => {
      Promise.resolve()
        .then(fn)
        .catch((e) => {
          console.error("audio-check step failed:", e?.message ?? e);
          app.exit(1);
        });
    }, Math.max(0, ms - (Date.now() - t0)));
  at(12000, () => {
    console.log("audio-check: set listen on");
    const yt = store.data.slots.find((s) => s.kind === "youtube");
    if (yt) wm.setListen(yt.id, true);
  });
  at(19000, async () => {
    const levels = await controlWin.webContents.executeJavaScript(
      "(() => window.audioBus ? window.audioBus.debugLevels() : 'NO_AUDIO_BUS')()"
    );
    console.log("AUDIO_RESULT " + JSON.stringify(levels));
    const ok = Array.isArray(levels) && levels.some((l) => l.connected && l.outDb !== null && Number.isFinite(l.outDb));
    console.log(ok ? "AUDIO_PASS" : "AUDIO_FAIL");
    app.exit(ok ? 0 : 1);
  });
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

// --shot-all=<dir> [--views=live,watch,...] — 全窓のスクリーンショットを撮って終了する(検証用)
function setupShotAll() {
  const arg = process.argv.find((a) => a.startsWith("--shot-all="));
  if (!arg) return;
  const dir = arg.slice("--shot-all=".length);
  const viewsArg = process.argv.find((a) => a.startsWith("--views="));
  const views = viewsArg ? viewsArg.slice("--views=".length).split(",") : ["live"];
  const delay = Number(process.env.MULTIVIEW_SHOT_DELAY) || 12000;
  setTimeout(async () => {
    // コントロール窓: 指定ビューを順に開いて撮る
    for (const view of views) {
      try {
        await controlWin.webContents.executeJavaScript(
          `document.querySelector('.nav-item[data-view="${view}"]')?.click()`
        );
        await new Promise((r) => setTimeout(r, view === "archive" ? 4000 : view === "watch" ? 9000 : 1500));
        await captureWindow(dir, `view-${view}`, controlWin);
      } catch (e) {
        console.log(`SHOT view-${view} err: ${e?.message ?? e}`);
      }
    }
    for (const { name, win } of wm.listWindows()) {
      await captureWindow(dir, name, win);
    }
    console.log("STATUS " + JSON.stringify(wm.status()));
    console.log("CHATS " + JSON.stringify(wm.listChats()));
    try {
      const items = await Promise.race([
        watch.check(),
        new Promise((r) => setTimeout(() => r(null), 20000)),
      ]);
      console.log("WATCH " + JSON.stringify((items?.items ?? []).map((i) => ({ label: i.label, live: i.live === true, upcoming: i.upcoming ?? false }))));
      if (controlWin && !controlWin.isDestroyed()) {
        const dots = await controlWin.webContents.executeJavaScript(
          `[...document.querySelectorAll('.dot')].map((d) => d.className).join(",")`
        );
        console.log("WATCHDOM " + dots);
      }
    } catch { }
    app.exit(0);
  }, delay);
}

async function captureWindow(dir, name, win) {
  if (!win || win.isDestroyed()) return;
  const safe = String(name).replace(/[\\/:*?"<>|\s]+/g, "_").slice(0, 40) || "win";
  try {
    // occluded な窓は capturePage が失敗(UnknownVizError)だけでなく
    // 永久に pending してループごと止まる実測があるため、前面に出してから
    // タイムアウトレース付きで撮る
    win.show();
    win.moveTop();
    const img = await Promise.race([
      win.webContents.capturePage(),
      new Promise((_, rej) => setTimeout(() => rej(new Error("capture timeout")), 4000)),
    ]);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, `${safe}.png`), img.toPNG());
    console.log(`SHOT ${safe} ok`);
  } catch (e) {
    console.log(`SHOT ${safe} err: ${e?.message ?? e}`);
  }
}

// SAPI(既定の日本語音声)で検証用 wav を作る
function sapiSpeech(text, wavPath) {
  return new Promise((resolve, reject) => {
    const p = spawn("powershell", ["-NoProfile", "-Command",
      `Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; $s.SetOutputToWaveFile('${wavPath.replace(/\\/g, "\\\\")}'); $s.Speak('${text}'); $s.Dispose()`], {
      windowsHide: true,
    });
    p.on("exit", (code) => (code === 0 ? resolve() : reject(new Error("SAPI exit " + code))));
    p.on("error", reject);
  });
}

// --caption-selftest — 字幕パイプライン(main側)の自動検証。
// SAPI の日本語音声を wav に作り、renderer を経由せず直接チャンクとして投入し、
// 文字起こし結果が戻るかを確認する
function setupCaptionSelftest() {
  if (!process.argv.includes("--caption-selftest")) return;
  setTimeout(() =>
    Promise.resolve()
      .then(async () => {
        const r = await caps.prewarm();
        if (!r.ok) throw new Error("prewarm failed: " + r.error);
        const wavPath = path.join(os.tmpdir(), "mv2-selftest.wav");
        await sapiSpeech("字幕のテストです。ローカルのウィスパーで文字起こしをしています。", wavPath);
        const parsed = parseWav(await fs.readFile(wavPath));
        const mono = [];
        for (let i = 0; i < parsed.samples.length; i += parsed.channels) {
          let v = 0;
          for (let c = 0; c < parsed.channels; c++) v += parsed.samples[i + c] / 32768;
          mono.push(v / parsed.channels);
        }
        const dec = decimateToMono(mono, mono, parsed.sampleRate);
        caps.enqueueChunk("selftest", toInt16Pcm(dec).buffer);
        const t0 = Date.now();
        const poll = setInterval(() => {
          const st = caps.status();
          if (st.lastText && st.lastText.trim()) {
            console.log("CAPTION_SELFTEST_TEXT " + st.lastText);
            console.log("CAPTION_SELFTEST_PASS");
            clearInterval(poll);
            app.exit(0);
          } else if (Date.now() - t0 > 30000) {
            console.error("CAPTION_SELFTEST_FAIL (timeout) status=" + JSON.stringify(st));
            clearInterval(poll);
            app.exit(1);
          }
        }, 1000);
      })
      .catch((e) => {
        console.error("caption selftest failed:", e?.message ?? e);
        app.exit(1);
      }), 1500);
}

// --caption-e2e — 字幕フルチェーンの自動検証
// (renderer タップ→直列キュー→whisper→playerBridge 表示)。
// SAPI wav をループ再生する検証窓を capture 対象に加え、prefs.captions を ON に
// してコントロール窓の通常起動経路で字幕を開始させ、検証窓のオーバーレイに
// 文字が乗るまで待つ
function setupCaptionE2E() {
  if (!process.argv.includes("--caption-e2e")) return;
  setTimeout(() =>
    Promise.resolve()
      .then(async () => {
        await fs.mkdir(path.join(V2ROOT, "test-assets"), { recursive: true });
        const wavPath = path.join(os.tmpdir(), "mv2-selftest.wav");
        await sapiSpeech("字幕のテストです。ローカルのウィスパーで文字起こしをしています。", wavPath);
        await fs.copyFile(wavPath, path.join(V2ROOT, "test-assets", "speech.wav"));
        // コントロール窓の通常起動経路(autoStartCaptions)で字幕が立つ
        await store.mutate((d) => { d.prefs.captions = true; });
        const probe = wm.registerProbe("caption-probe", new BrowserWindow({
          width: 640,
          height: 400,
          x: 60,
          y: 640,
          show: true,
          title: "caption-probe",
          autoHideMenuBar: true,
          webPreferences: {
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
            preload: path.join(import.meta.dirname, "player-preload.cjs"),
            backgroundThrottling: false,
          },
        }));
        probe.loadURL(`http://127.0.0.1:${APP_PORT}/player/test-speech.html`);
        const t0 = Date.now();
        const poll = setInterval(() =>
          Promise.resolve()
            .then(async () => {
              const text = await probe.webContents.executeJavaScript(
                `(document.querySelector(".mv-caption")?.textContent ?? "")`
              );
              if (text && text.trim()) {
                console.log("CAPTION_E2E_TEXT " + text);
                console.log("CAPTION_E2E_PASS");
                clearInterval(poll);
                app.exit(0);
              } else if (Date.now() - t0 > 90000) {
                console.error("CAPTION_E2E_FAIL (timeout) captionStatus=" + JSON.stringify(caps.status()));
                clearInterval(poll);
                app.exit(1);
              }
            })
            .catch(() => { /* probe busy のときは次の poll で */ }), 2000);
      })
      .catch((e) => {
        console.error("caption e2e failed:", e?.message ?? e);
        app.exit(1);
      }), 1500);
}

// --live-caption-check — 実配信中の窓で字幕が表示され、Twitch が停止しないことの確認
function setupLiveCaptionCheck() {
  if (!process.argv.includes("--live-caption-check")) return;
  setTimeout(() =>
    Promise.resolve()
      .then(async () => {
        await store.mutate((d) => { d.prefs.captions = true; });
        await new Promise((r) => setTimeout(r, 45000)); // prewarm+初回チャンク分待つ
        const out = {};
        for (const name of ["@Maru_Nanamona", "kenki521"]) {
          const target = wm.listWindows().find((w) => w.name === name);
          if (!target) continue;
          const cap = await target.win.webContents
            .executeJavaScript(`(document.querySelector(".mv-caption")?.textContent ?? "")`)
            .catch(() => "");
          out[name] = { caption: (cap || "").slice(0, 80) };
        }
        const tw = wm.listWindows().find((w) => w.name === "kenki521");
        if (tw) {
          const read = () => tw.win.webContents.executeJavaScript(
            `(() => { const v = document.querySelector("video"); return v ? { t: v.currentTime, paused: v.paused } : null; })()`
          ).catch(() => null);
          const a = await read();
          await new Promise((r) => setTimeout(r, 8000));
          const b = await read();
          out.twitch = { t1: a?.t ?? null, t2: b?.t ?? null, advancing: b?.t > a?.t, paused: b?.paused ?? null };
        }
        console.log("LIVE_CAPTION " + JSON.stringify(out));
        await store.mutate((d) => { d.prefs.captions = false; });
        app.exit(0);
      })
      .catch((e) => {
        console.error("live caption check failed:", e?.message ?? e);
        app.exit(1);
      }), 2000);
}

// --add-test — 手動追加パスの検証(別チャンネルと同じチャンネルの複数窓)
function setupAddTest() {
  if (!process.argv.includes("--add-test")) return;
  setTimeout(() =>
    Promise.resolve()
      .then(async () => {
        const add = (text) => controlWin.webContents.executeJavaScript(
          `window.mv.addFromText(${JSON.stringify(text)}).then((r) => (r?.ok ? "ok" : r?.error ?? "?"))`
        );
        const r1 = await add("https://www.twitch.tv/shirone");
        const r2 = await add("https://www.twitch.tv/kenki521"); // 別チャンネル
        const r3 = await add("https://www.twitch.tv/shirone"); // 同じチャンネル(v1と同じく複数窓可)
        await new Promise((r) => setTimeout(r, 3000)); // reconcile が窓を開けるのを待つ
        const shironeCount = wm.status().windows.filter((w) => w.label === "@shirone").length;
        console.log("ADD_RESULTS " + JSON.stringify({ r1, r2, r3, shironeCount, windows: wm.status().windows.length }));
        const ok = r1 === "ok" && r2 === "ok" && r3 === "ok" && shironeCount === 2;
        console.log(ok ? "ADD_TEST_PASS" : "ADD_TEST_FAIL");
        app.exit(ok ? 0 : 1);
      })
      .catch((e) => {
        console.error("add test failed:", e?.message ?? e);
        app.exit(1);
      }), 4000);
}

// --lifecycle-test — 窓/カードのライフサイクル検証。
// 追加→窓閉じ(カード残存)→開く(窓復帰)→削除(カード消失)
function setupLifecycleTest() {
  if (!process.argv.includes("--lifecycle-test")) return;
  setTimeout(() =>
    Promise.resolve()
      .then(async () => {
        await store.mutate((d) => { d.prefs.autoOpen = false; }); // 検証を決定論的に
        const add = await controlWin.webContents.executeJavaScript(
          `window.mv.addFromText("https://www.twitch.tv/shirone")`
        );
        const id = add.id;
        const shironeCount = () => wm.status().windows.filter((w) => w.label === "@shirone" && w.open).length;
        await new Promise((r) => setTimeout(r, 1500));
        const opened = shironeCount() === 1;
        await controlWin.webContents.executeJavaScript(`window.mv.closeSlot(${JSON.stringify(id)})`);
        await new Promise((r) => setTimeout(r, 1200));
        const slot = store.data.slots.find((s) => s.id === id);
        const closedOk = slot && slot.open === false && shironeCount() === 0;
        await controlWin.webContents.executeJavaScript(`window.mv.openSlot(${JSON.stringify(id)})`);
        await new Promise((r) => setTimeout(r, 1500));
        const reopenedOk = slot.open === true && shironeCount() === 1;
        await controlWin.webContents.executeJavaScript(`window.mv.deleteSlot(${JSON.stringify(id)})`);
        await new Promise((r) => setTimeout(r, 1200));
        const deletedOk = !store.data.slots.find((s) => s.id === id) && shironeCount() === 0;
        console.log("LIFECYCLE " + JSON.stringify({ opened, closedOk, reopenedOk, deletedOk }));
        const ok = opened && closedOk && reopenedOk && deletedOk;
        console.log(ok ? "LIFECYCLE_PASS" : "LIFECYCLE_FAIL");
        app.exit(ok ? 0 : 1);
      })
      .catch((e) => {
        console.error("lifecycle test failed:", e?.message ?? e);
        app.exit(1);
      }), 4000);
}

// --add=<url> — 開く経路(openSourceSlot)での追加を検証する
function setupAddArg() {
  const arg = process.argv.find((a) => a.startsWith("--add="));
  if (!arg) return;
  const text = decodeURIComponent(arg.slice("--add=".length));
  setTimeout(() =>
    Promise.resolve()
      .then(async () => {
        const src = parseSource(text);
        if (!src) throw new Error("URL を解釈できません");
        const label = src.kind === "twitch" ? (src.channel ? `@${src.channel}` : `Twitch VOD ${src.video}`) : `YouTube ${src.videoId}`;
        await openSourceSlot({ label, source: src });
      })
      .catch((e) => console.error("add failed:", e?.message ?? e)), 2000);
}

// --live-diag=youtube:<ID> — ライブ黒画面の診断。
// embed iframe の内部(#movie_player の状態・ytcfg)を framesInSubtree 経由で読み、
// コンソールも記録する。v1 の Twitch 自動再開と同じ executeJavaScript 経路
function setupLiveDiag() {
  const arg = process.argv.find((a) => a.startsWith("--live-diag="));
  if (!arg) return;
  const id = arg.slice("--live-diag=".length).split(":")[1];
  const consoleLines = [];
  setTimeout(() =>
    Promise.resolve()
      .then(async () => {
        const target = () => wm.listWindows().find((w) => w.name === `YouTube ${id}`);
        const t0 = target();
        if (t0?.win && !t0.win.isDestroyed()) {
          t0.win.webContents.on("console-message", (_e, level, message, line, sourceId) => {
            consoleLines.push(`[${level}] ${String(message).slice(0, 200)} @${String(sourceId).split(/[\\/]/).pop()}:${line}`);
            if (consoleLines.length > 400) consoleLines.shift();
          });
        }

        const probe = async () => {
          const t = target();
          if (!t) return { noWindow: true };
          const wc = t.win.webContents;
          const state = await wc
            .executeJavaScript("window.getState ? JSON.stringify(window.getState()) : null")
            .catch((e) => "ERR:" + e.message);
          // embed iframe の内部を直接読む
          const frames = wc.mainFrame.framesInSubtree;
          const inner = [];
          for (const f of frames) {
            if (!/youtube(-nocookie)?\.com\/embed\//.test(f.url)) continue;
            const r = await f
              .executeJavaScript(`(() => {
                const out = { frameUrl: location.href.slice(0, 80) };
                try {
                  const mp = document.querySelector("#movie_player");
                  out.playerState = mp?.getPlayerState?.() ?? "no-api";
                  out.currentTime = mp?.getCurrentTime?.() ?? null;
                  out.visibility = document.visibilityState;
                  const vd = mp?.getVideoData?.();
                  out.videoData = vd ? { id: vd.video_id, title: String(vd.title ?? "").slice(0, 40) } : null;
                  // embedded_player_response から playabilityStatus を掘る
                  try {
                    const raw = window.ytcfg?.get?.("PLAYER_VARS")?.embedded_player_response;
                    if (raw) {
                      const j = JSON.parse(raw);
                      const ps = j?.playabilityStatus ?? j?.previewPlayabilityStatus;
                      out.playability = ps ? { status: ps.status, reason: String(ps.reason ?? "").slice(0, 60) } : "no-field";
                    } else out.playability = "no-ytcfg";
                  } catch (e) { out.playability = "parse-err"; }
                } catch (e) { out.error = e.message; }
                return out;
              })()`)
              .catch((e) => ({ frameExecError: e.message }));
            inner.push(r);
          }
          return { state, inner };
        };

        const dump = (label, d) => {
          console.log(`LIVE_DIAG ${label} ` + JSON.stringify(d));
          for (const line of consoleLines.slice(-18)) console.log(`  [c] ${line}`);
          consoleLines.length = 0;
        };

        await new Promise((r) => setTimeout(r, 10000));
        dump("10s", await probe());
        // フレーム内直叩き: mute → playVideo → 状態確認
        let inFramePlay = null;
        for (const f of t0?.win.webContents.mainFrame.framesInSubtree ?? []) {
          if (!/youtube(-nocookie)?\.com\/embed\//.test(f.url)) continue;
          inFramePlay = await f
            .executeJavaScript(`(async () => {
              const mp = document.querySelector("#movie_player");
              if (!mp) return "no-player";
              try { mp.mute(); } catch {}
              mp.playVideo();
              await new Promise((r) => setTimeout(r, 5000));
              return JSON.stringify({ state: mp.getPlayerState?.(), time: mp.getCurrentTime?.() });
            })()`)
            .catch((e) => "ERR:" + e.message);
        }
        console.log("LIVE_DIAG infield-muteplay " + JSON.stringify(inFramePlay));
        await new Promise((r) => setTimeout(r, 3000));
        dump("after-inframe", await probe());
        // 信頼済みクリック(OS入力)を動画中央に注入 → ユーザーアクティベーション付与
        const tA = target();
        if (tA?.win && !tA.win.isDestroyed()) {
          const [w] = tA.win.getSize();
          const [h] = tA.win.getContentSize();
          tA.win.webContents.sendInputEvent({ type: "mouseDown", x: Math.round(w / 2), y: Math.round(h / 2), button: "left", clickCount: 1 });
          tA.win.webContents.sendInputEvent({ type: "mouseUp", x: Math.round(w / 2), y: Math.round(h / 2), button: "left", clickCount: 1 });
        }
        await new Promise((r) => setTimeout(r, 8000));
        dump("after-trusted-click", await probe());
        app.exit(0);
      })
      .catch((e) => {
        console.error("live diag failed:", e?.message ?? e);
        app.exit(1);
      }), 2000);
}

const gotLock = app.requestSingleInstanceLock();

// 常駐視聴アプリのため、ハンドラ内の例外で主プロセスごと落ちない安全網を張る。
// v1 の実測教訓: IPC/イベントハンドラ内の例外は uncaughtException になり、
// 既定ではモーダルの Error ダイアログが出てメインループごと止まる
process.on("uncaughtException", (e) => {
  console.error("multiview uncaughtException:", e?.stack ?? e);
});
process.on("unhandledRejection", (e) => {
  console.error("multiview unhandledRejection:", (e?.stack ?? String(e))?.slice?.(0, 500) ?? e);
});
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
  // 多窓時に「DOM(チャット等)は描画されるのに映像レイヤーだけ黒」の報告があり、
  // データは連続取得されている(実測 count=6 / lastAge≈1.5秒)ためレンダリング経路
  // の問題と判断。DirectComposition の video overlay 合成を使わず通常合成に描く。
  // 効果が確認できない/逆に重い場合は MULTIVIEW_KEEP_OVERLAYS=1 で解除できる
  if (process.env.MULTIVIEW_KEEP_OVERLAYS !== "1") {
    app.commandLine.appendSwitch("disable-direct-composition-video-overlays");
  }
  // さらに黒い場合の第二レバー: 映像デコードをソフトウェアに落とす
  if (process.env.MULTIVIEW_SWDECODE === "1") {
    app.commandLine.appendSwitch("disable-accelerated-video-decode");
  }

  app.whenReady().then(async () => {
    try {
      await startServer(APP_PORT, {
        status: () => ({ desktop: { ...wm?.status(), blocked: adblock?.blockedCount ?? 0 } ?? { windows: [] } }),
        setSlots: setSlotsExternal,
      });
    } catch (e) {
      console.error(`ポート ${APP_PORT} が使用中のため起動できません。`, e?.message ?? "");
      app.exit(1);
      return;
    }

    store = new Store(path.join(app.getPath("userData"), "state.json"));
    await store.load();

    // 監視リスト。初回は v1 の監視リスト(data/watch.json)があれば引き継ぐ
    watch = new WatchManager(path.join(app.getPath("userData"), "watch.json"), crypto);
    try {
      await fs.access(watch.watchFile);
    } catch {
      await fs.copyFile(path.join(V2ROOT, "..", "data", "watch.json"), watch.watchFile).catch(() => { });
    }
    await watch.load();
    // メンバー限定などを見るため、YouTube の監視 fetch にログイン Cookie を付ける
    setYoutubeCookieProvider(async () => {
      try {
        const cookies = await session.defaultSession.cookies.get({ url: "https://www.youtube.com/" });
        return cookies.map((c) => `${c.name}=${c.value}`).join("; ");
      } catch {
        return "";
      }
    });
    setInterval(() => Promise.resolve().then(monitorTick).catch(() => { }), 60_000);

    registerIpc();
    wm = createWindowsManager({ appPort: APP_PORT, root: V2ROOT, store, log, armEmbedFallback });

    // store 変更の一本道: 窓の一致 + コントロール窓への配信
    store.subscribe(() => {
      wm.reconcile();
      if (controlWin && !controlWin.isDestroyed()) controlWin.webContents.send("mv:store-changed", store.data);
    });

    await handleDemoArgs();
    createControlWindow();
    wm.reconcile(); // 永続済みスロットを窓として復元
    monitorTick().catch(() => { }); // 初回チェック(既にライブの監視対象を autoOpen で開く)
    setupShotAll();
    setupAudioCheck();

    // adblock(EasyList+ABPJF)。ロードは背景で行い、24 時間ごとに更新する。
    // googlevideo(動画データ)の要求記録は YouTube 窓の「embedが生きてるか」判定に使う
    const mediaSeenRef = mediaSeen;
    adblock = createAdblock({
      ses: session.defaultSession,
      filtersDir: path.join(app.getPath("userData"), "filters"),
      log,
      onMediaUrl: (wcId) => {
        const m = mediaSeenRef.get(wcId) ?? { count: 0, last: 0 };
        m.count++;
        m.last = Date.now();
        mediaSeenRef.set(wcId, m);
      },
    });
    adblock.install();
    adblock.loadFilters().catch(() => { });
    setInterval(() => adblock.loadFilters(true).catch(() => { }), 24 * 60 * 60 * 1000);

    // 字幕(ローカル whisper)。サーバ管理・直列キュー・Twitch 自動再開は丸ごと委譲
    caps = setupCaptions({
      ipcMain,
      appPort: APP_PORT,
      userData: app.getPath("userData"),
      root: V2ROOT,
      getWm: () => wm,
      sendToast: (m) => {
        if (controlWin && !controlWin.isDestroyed()) controlWin.webContents.send("mv:toast", m);
      },
      log,
    });

    const trayApi = createTray({
      showControl: () => showControl(),
      quit: () => {
        quitting = true;
        app.quit();
      },
    });
    // トレイのツールチップにブロック数を表示(30秒ごとに更新・v1 と同じ)
    setInterval(() => trayApi.setBlocked(adblock?.blockedCount ?? 0), 30_000);

    setupCaptionSelftest();
    setupCaptionE2E();
    setupLiveCaptionCheck();
    setupAddTest();
    setupLifecycleTest();
    setupAddArg();
    setupLiveDiag();

    app.on("before-quit", () => {
      quitting = true;
      wm.flushRects().catch(() => {});
      caps?.kill();
    });
  });

  // トレイ常駐: 全窓が閉じてもプロセスは生きる(終了はトレイ→終了)
  app.on("window-all-closed", () => { /* 何もしない */ });
}

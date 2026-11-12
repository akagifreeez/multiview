// tests/app-logic.test.mjs — renderer(app.js)のロジックを Node の vm で実走するテスト
// 実行: node --test tests/
//
// app.js はブラウザ向けの為、最小の DOM/localStorage スタブを備えた vm サンドボックスで
// 読み込む。関数宣言はグローバルに出るので、自由配置・スナップ・ドラッグ・
// pushLayoutData(ビュー矩形計算)などを直接呼んで検証する。
//
// 注意: テスト名に [既知バグ] とあるものは現状の欠陥を固定化する性格のテスト。
// P1-1/P1-2/P2-3/P2-4 の指摘は 2026-10-28 の修正で解消済み(該当テストは回帰テストと
// して期待値を反転済み)。P3-3/P3-4/P3-5/P3-11/P3-12 も同日の修正で解消・追加した。
// 詳細は REVIEW-2026-10-28.md。

"use strict";

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import path from "node:path";

const APP_SRC = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "app.js"), "utf8");

// vm コンテキスト内で生成されたオブジェクトはプロトタイプが別レルムのため
// deepStrictEqual が落ちる。JSON 文字列比較で値のみ検証する
const jsonEq = (actual, expected, msg) =>
  assert.equal(JSON.stringify(actual), JSON.stringify(expected), msg);

// ── DOM スタブ ───────────────────────────────

function makeEl(tag) {
  const el = {
    tagName: tag ?? "div",
    style: { setProperty() { } },
    dataset: {},
    hidden: false,
    children: [],
    value: "",
    textContent: "",
    title: "",
    disabled: false,
    classList: {
      toggle() { }, add() { }, remove() { },
      contains() { return false; },
    },
    __listeners: {},
    __memo: new Map(),
    addEventListener(type, fn) { (el.__listeners[type] ??= []).push(fn); },
    removeEventListener(type, fn) {
      const a = el.__listeners[type] ?? [];
      const i = a.indexOf(fn);
      if (i >= 0) a.splice(i, 1);
    },
    fire(type, ev) { for (const fn of [...(el.__listeners[type] ?? [])]) fn(ev); },
    append(...n) { el.children.push(...n); },
    appendChild(n) { el.children.push(n); return n; },
    remove() { },
    replaceChildren(...n) { el.children = n; },
    focus() { }, blur() { },
    setAttribute() { }, getAttribute() { return null; },
    setPointerCapture() { }, releasePointerCapture() { },
    closest() { return null; },
    querySelector(sel) {
      if (!el.__memo.has(sel)) el.__memo.set(sel, makeEl(sel));
      return el.__memo.get(sel);
    },
    querySelectorAll() { return []; },
    getBoundingClientRect() {
      return { x: 10, y: 10, left: 10, top: 10, right: 650, bottom: 370, width: 640, height: 360 };
    },
    get lastElementChild() { return el.children[el.children.length - 1] ?? null; },
    clientWidth: 1200,
    clientHeight: 800,
    scrollTop: 0,
    scrollHeight: 900,
  };
  el.content = { firstElementChild: { cloneNode: () => makeEl("section") } };
  return el;
}

function makeLS(store = new Map()) {
  return {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => { store.delete(k); },
    key: (i) => [...store.keys()][i] ?? null,
    get length() { return store.size; },
    clear: () => store.clear(),
    __store: store,
  };
}

// ── app.js を読み込んだサンドボックス ─────────

function makeApp({ desktop = true, seedSlots = null, lsFree = null, recordTimers = false, zoomFactor = undefined } = {}) {
  const store = new Map();
  if (seedSlots) store.set("multiview.default.slots.v2", JSON.stringify(seedSlots));
  if (lsFree !== null) store.set("multiview.default.freelayout", lsFree);

  const calls = []; // setFreeMode の順序制約検証用の記録
  const rafQueue = [];
  const winListeners = {};
  const ipc = { setSlots: [], sync: [], chatBounds: [] };

  const sandbox = {
    console,
    crypto,
    URL, URLSearchParams, // Node ホスト由来の組み込み(vm コンテキストには無い)
    setTimeout, clearTimeout, setInterval, clearInterval,
    requestAnimationFrame: (cb) => { rafQueue.push(cb); return rafQueue.length; },
    cancelAnimationFrame: () => { },
    innerWidth: 1280,
    innerHeight: 800,
    devicePixelRatio: 1,
    addEventListener: (t, fn) => { (winListeners[t] ??= []).push(fn); },
    removeEventListener: () => { },
    dispatchEvent: () => true,
    CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    PointerEvent: class PointerEvent { constructor(type, init) { Object.assign(this, init); this.type = type; } },
    MouseEvent: class MouseEvent { constructor(type, init) { Object.assign(this, init); this.type = type; } },
    location: { search: "", origin: "http://127.0.0.1:8813", hostname: "127.0.0.1", pathname: "/", protocol: "http:", reload() { } },
    navigator: {},
    localStorage: makeLS(store),
    sessionStorage: makeLS(new Map()),
  };
  sandbox.window = sandbox;

  // recordTimers=true: setTimeout を記録して発火を手動制御する(長期待機の分割検証用)
  const timers = [];
  if (recordTimers) {
    sandbox.setTimeout = (fn, ms = 0) => { timers.push({ fn, ms }); return timers.length; };
    sandbox.clearTimeout = () => { };
  }

  // document スタブ(getElementById は要求ごとに安定なスタブを返す)
  const els = new Map();
  const docMemo = new Map();
  sandbox.document = {
    getElementById(id) {
      if (!els.has(id)) els.set(id, makeEl("#" + id));
      return els.get(id);
    },
    querySelector(sel) {
      if (!docMemo.has(sel)) {
        const el = makeEl(sel);
        if (sel === ".toolbar") {
          el.getBoundingClientRect = () => ({ x: 0, y: 0, left: 0, top: 0, right: 1280, bottom: 52, width: 1280, height: 52 });
        }
        docMemo.set(sel, el);
      }
      return docMemo.get(sel);
    },
    querySelectorAll() { return []; },
    createElement(tag) { return makeEl(tag); },
    documentElement: makeEl("html"),
    body: makeEl("body"),
  };

  // grid は classList と矩形取得を記録して順序制約を検証できるようにする
  const grid = sandbox.document.getElementById("grid");
  grid.classList = {
    toggle(name, on) { calls.push(["toggle-class", name, !!on]); },
    add(n) { calls.push(["add-class", n]); },
    remove(n) { calls.push(["remove-class", n]); },
    contains() { return false; },
  };
  grid.getBoundingClientRect = () => {
    calls.push(["measure-grid"]);
    return { x: 0, y: 0, left: 0, top: 0, right: 1200, bottom: 800, width: 1200, height: 800 };
  };

  if (desktop) {
    sandbox.multiview = {
      desktop: true,
      captureIds: async () => [],
      setSlots: async (p) => { ipc.setSlots.push(p); return true; },
      setSlotsSync: (p) => { ipc.sync.push(p); },
      raiseView: async () => true,
      playerCommand: async () => true,
      chatSubscribe: async () => ({ ok: true }),
      chatUnsubscribe: async () => ({ ok: true }),
      chatSetBounds: (id, rect) => { ipc.chatBounds.push({ id, rect }); return true; },
      chatRemoveSlot: () => true,
      onViewChanged() { }, onViewRaised() { },
      reloadProfile: async () => ({ ok: true }),
      openProfiles: async () => [],
      newWindow: async () => ({ profile: "2" }),
      openLogin: async () => ({ ok: true }),
      watchList: async () => ({ list: [] }),
      archiveList: async () => [],
      videoStartTs: async () => null,
      playerState: async () => null,
      reloadSlot: () => true,
      captionChunk: async () => ({ ok: true }),
      captionEngine: async () => ({ ok: true }),
      captionPrewarm: async () => ({ ok: true }),
      captionRepair: async () => ({ ok: true, reloaded: 0 }),
      captionActive() { },
      onOpenLive() { },
      onToast() { },
      // P3-13: Ctrl+ズームの倍率スタブ(未指定なら API 無し=実装のフォールバック 1 が効く)
      ...(zoomFactor !== undefined ? { getZoomFactor: () => zoomFactor } : {}),
    };
  }

  const flushRaf = () => {
    for (let i = 0; i < 20 && rafQueue.length; i++) {
      const cbs = rafQueue.splice(0);
      for (const cb of cbs) cb();
    }
  };
  const slotEl = (id) => grid.querySelector(`.slot[data-id="${id}"]`); // pushLayoutData/setFreeMode が参照する側
  const domSlot = (id) => grid.children.find((c) => c.dataset.id === id) ?? null; // renderSlot が作った複製
  const savedSlots = () => JSON.parse(sandbox.localStorage.getItem("multiview.default.slots.v2") ?? "[]");
  const fireWin = (type, ev) => { for (const fn of [...(winListeners[type] ?? [])]) fn(ev); };
  const pointerEv = (over) => ({
    button: 0, pointerId: 7, bubbles: true, target: makeEl("div"),
    preventDefault() { }, ...over,
  });

  let loadError = null;
  try {
    vm.runInNewContext(APP_SRC, sandbox, { filename: "app.js" });
  } catch (e) {
    loadError = e;
  }
  if (!loadError) flushRaf();

  return { sandbox, calls, ipc, flushRaf, slotEl, domSlot, savedSlots, fireWin, pointerEv, loadError, store, timers };
}

// ── P1: Web 版起動(修正済み・回帰テスト)─────

test("[P1-1 修正] Web 版(window.multiview 無し)でも app.js が完走する", () => {
  const app = makeApp({
    desktop: false,
    seedSlots: [{ id: "a", kind: "youtube", videoId: "jNQXAC9IVRw", audio: {} }],
  });
  // 旧実装は app.js:437 の window.multiview.onToast?.(...) で TypeError になり
  // renderAll・ツールバーのリスナー登録まで到達しなかった
  assert.equal(app.loadError, null);
  // renderAll まで到達 = スロットの DOM が作られている
  assert.ok(app.domSlot("a"), "シードスロットの DOM が作られた");
  // ツールバーの初期化も到達済み = addSlot が機能する(追加ボタン相当)
  const slot = app.sandbox.addSlot();
  assert.ok(slot.id, "addSlot が例外なく動く");
  assert.equal(app.savedSlots().length, 2);
});

test("[P1-2 修正] Web 版の playerCommand はスロット DOM の iframe へ postMessage する", () => {
  const app = makeApp({ desktop: false });
  // 実装は grid 上のスロット DOM から .slot-iframe を引くため、同じ selector の
  // スタブに contentWindow を仕込む
  const sent = [];
  const iframe = app.sandbox.document.getElementById("grid")
    .querySelector('.slot[data-id="x"] .slot-iframe');
  iframe.contentWindow = { postMessage: (msg) => sent.push(msg) };
  app.sandbox.playerCommand({ id: "x", kind: "youtube" }, "setVolume", [42]);
  assert.equal(sent.length, 1);
  const payload = JSON.parse(sent[0]);
  assert.equal(payload.event, "command");
  assert.equal(payload.func, "setVolume");
  assert.deepEqual(payload.args, [42]);
  // iframe 未読込(contentWindow 無し)のスロットでは例外を出さず黙ってスキップ
  // 旧実装は削除済みの iframeOf() を呼び ReferenceError だった
  assert.doesNotThrow(() => app.sandbox.playerCommand({ id: "y", kind: "youtube" }, "mute", []));
});

// ── parseSource / normalizeSlot ───────────────

test("parseSource: YouTube URL 形式の一式", () => {
  const p = makeApp().sandbox.parseSource;
  jsonEq(p("https://youtu.be/dQw4w9WgXcQ"), { kind: "youtube", videoId: "dQw4w9WgXcQ" });
  jsonEq(p("https://www.youtube.com/watch?v=jNQXAC9IVRw"), { kind: "youtube", videoId: "jNQXAC9IVRw" });
  jsonEq(p("https://www.youtube.com/live/abcDEF123_4"), { kind: "youtube", videoId: "abcDEF123_4" });
  jsonEq(p("https://www.youtube.com/shorts/abcdefghijk"), { kind: "youtube", videoId: "abcdefghijk" });
  jsonEq(p("https://www.youtube.com/embed/abcdefghijk?t=1"), { kind: "youtube", videoId: "abcdefghijk" });
  jsonEq(p("dQw4w9WgXcQ"), { kind: "youtube", videoId: "dQw4w9WgXcQ" });
});

test("[P3-4 修正] watch?nov= のような部分的なパラメータ名を v= と誤認しない", () => {
  const p = makeApp().sandbox.parseSource;
  // 旧実装の watch\?[^#]*v= は nov= の中の v= に一致し、後続の値を動画IDとして掴んだ
  assert.equal(p("https://www.youtube.com/watch?nov=ABCDEFGHIJK"), null);
  // 本物の v= は先頭パラメータでも & の後でも拾う
  jsonEq(p("https://www.youtube.com/watch?v=jNQXAC9IVRw&t=1"), { kind: "youtube", videoId: "jNQXAC9IVRw" });
  jsonEq(p("https://www.youtube.com/watch?app=desktop&v=jNQXAC9IVRw"), { kind: "youtube", videoId: "jNQXAC9IVRw" });
});

test("parseSource: Twitch チャンネル・VOD・裸チャンネル名", () => {
  const p = makeApp().sandbox.parseSource;
  jsonEq(p("https://www.twitch.tv/shirone"), { kind: "twitch", channel: "shirone" });
  jsonEq(p("https://www.twitch.tv/Shirone"), { kind: "twitch", channel: "shirone" });
  jsonEq(p("Shirone"), { kind: "twitch", channel: "shirone" });
  jsonEq(p("https://www.twitch.tv/videos/123456789"), { kind: "twitch", video: "123456789", channel: null });
  // [P3-3 修正] VOD ID が規定外(短すぎ・数字以外)の /videos/ URL は非対応(null)。
  // 旧実装は VOD 判定から落ちてチャンネル "videos" として解釈されていた
  assert.equal(p("https://www.twitch.tv/videos/123"), null);
  assert.equal(p("https://www.twitch.tv/videos/abcdefghijk"), null);
  // チャンネルの videos タブ(<channel>/videos)は今までどおりチャンネルとして開ける
  jsonEq(p("https://www.twitch.tv/shirone/videos"), { kind: "twitch", channel: "shirone" });
});

test("parseSource: 不正入力は null", () => {
  const p = makeApp().sandbox.parseSource;
  assert.equal(p(""), null);
  assert.equal(p(null), null);
  assert.equal(p("https://vimeo.com/123"), null);
  jsonEq(p("abcdefghij"), { kind: "twitch", channel: "abcdefghij" }); // 3-25文字の裸英数はTwitchチャンネル(仕様)
  assert.equal(p("a-b-c-d"), null); // 記号混じりは不可(TwitchもYouTube ID([\w-]{11})も満たさない)
  assert.equal(p("ab"), null);
});

test("normalizeSlot: 矩形は有限値のみ保持し、音量は 0-100 に丸める", () => {
  const n = makeApp().sandbox.normalizeSlot;
  const base = { id: "a", kind: "youtube", videoId: "jNQXAC9IVRw", audio: {} };
  jsonEq(n({ ...base, rect: { x: 10.4, y: -0.6, w: 640.5, h: 394.49 } }).rect, { x: 10, y: -1, w: 641, h: 394 });
  assert.equal(n({ ...base, rect: { x: NaN, y: 0, w: 100, h: 100 } }).rect, undefined);
  assert.equal(n({ ...base, rect: { x: Infinity, y: 0, w: 100, h: 100 } }).rect, undefined);
  // [P3-12 修正] 負・ゼロの w/h(localStorage 手編集でのみ発生)も破棄する
  assert.equal(n({ ...base, rect: { x: 10, y: 10, w: -640, h: 394 } }).rect, undefined);
  assert.equal(n({ ...base, rect: { x: 10, y: 10, w: 640, h: 0 } }).rect, undefined);
  assert.equal(n({ ...base }).rect, undefined);
  assert.equal(n({ ...base, audio: { volume: 150 } }).audio.volume, 100);
  assert.equal(n({ ...base, audio: { volume: -3 } }).audio.volume, 0);
  assert.equal(n({ ...base, audio: { volume: 80.6 } }).audio.volume, 81);
  assert.equal(n({ ...base, audio: {} }).audio.volume, 100); // 未指定は既定100
});

test("loadSlots: 保存済み listen=true は起動時に強制 OFF、不正スロットは除外", () => {
  const app = makeApp({
    desktop: true,
    seedSlots: [
      { id: "a", kind: "youtube", videoId: "jNQXAC9IVRw", audio: { volume: 80, listen: true } },
      { id: "bad", kind: "youtube", videoId: "short", audio: {} }, // 11文字未満
      { id: "c", kind: "twitch", channel: "shirone", audio: { volume: 50, listen: true } },
    ],
  });
  app.sandbox.saveSlots(); // 読み込み結果を改めて書き出して検証
  const saved = app.savedSlots();
  assert.equal(saved.length, 2);
  assert.equal(saved.every((s) => s.audio.listen === false), true);
});

// ── 自由配置: グリッド→自由配置の矩形変換 ─────

test("setFreeMode(true): 矩形は .free 適用『前』の静的位置から測る(順序制約)", () => {
  const app = makeApp({
    desktop: true,
    seedSlots: [{ id: "a", kind: "youtube", videoId: "jNQXAC9IVRw", audio: {} }],
  });
  // グリッドモードでの静的位置を模擬(画面内・測定可能な幅)
  app.slotEl("a").getBoundingClientRect = () => {
    app.calls.push(["measure-slot", "a"]);
    return { x: 32, y: 84, left: 32, top: 84, right: 608, bottom: 420, width: 576, height: 336 };
  };
  app.sandbox.setFreeMode(true);
  // 測定結果がそのまま矩形になる(絶対配置に崩れた後の値ではない)
  const saved = app.savedSlots();
  // setFreeMode 自体は保存しない(ドラッグ確定時の saveSlots で入る)ため
  // DOM への適用結果で検証する
  const el = app.slotEl("a");
  assert.equal(el.style.left, "32px");
  assert.equal(el.style.top, "84px");
  assert.equal(el.style.width, "576px");
  assert.equal(el.style.height, "336px");
  // 順序: 矩形測定が .free クラス付与より前であること
  const measureIdx = app.calls.findIndex((c) => c[0] === "measure-slot");
  const toggleIdx = app.calls.findIndex((c) => c[0] === "toggle-class" && c[1] === "free" && c[2] === true);
  assert.ok(measureIdx >= 0, "スロット矩形の測定が行われた");
  assert.ok(toggleIdx >= 0, ".free クラス付与が行われた");
  assert.ok(measureIdx < toggleIdx, "測定が .free 適用の前であること");
});

test("setFreeMode(true): 既存矩形の画面外はみ出しは丸められる", () => {
  const app = makeApp({
    desktop: true,
    seedSlots: [{ id: "a", kind: "youtube", videoId: "jNQXAC9IVRw", audio: {}, rect: { x: 5000, y: -20, w: 640, h: 394 } }],
  });
  app.sandbox.setFreeMode(true);
  const el = app.slotEl("a");
  // cw=1200: x=1200-640-16=544 へ、y<0 は 16 へ
  assert.equal(el.style.left, "544px");
  assert.equal(el.style.top, "16px");
});

test("setFreeMode(false): ドラッグで付けた位置指定は解除される", () => {
  const app = makeApp({
    desktop: true,
    seedSlots: [{ id: "a", kind: "youtube", videoId: "jNQXAC9IVRw", audio: {}, rect: { x: 100, y: 100, w: 640, h: 394 } }],
    lsFree: "1",
  });
  app.sandbox.setFreeMode(true);
  // ドラッグで位置を動かす(複製要素に style が付く)
  const dom = startDrag(app, "a", { x: 200, y: 150 });
  dom.fire("pointermove", app.pointerEv({ clientX: 260, clientY: 190 }));
  dom.fire("pointerup", app.pointerEv({ clientX: 260, clientY: 190 }));
  assert.equal(dom.style.left, "160px");
  // グリッドモードへ戻すと style が空に戻る
  app.sandbox.setFreeMode(false);
  assert.equal(dom.style.left, "");
  assert.equal(dom.style.top, "");
  assert.equal(dom.style.width, "");
});

test("ensureFreeRect: 新規スロットの初期矩形は16:9+操作バー(先頭は x=16,y=16)", () => {
  const app = makeApp({ desktop: true }); // 既存スロット0 → 行送り0 → x=16,y=16
  app.sandbox.setFreeMode(true);
  const slot = app.sandbox.addSlot();
  assert.equal(slot.rect.x, 16);
  assert.equal(slot.rect.y, 16);
  assert.equal(slot.rect.w, 640);
  assert.equal(slot.rect.h, 394); // 640*9/16+34
});

// 2つの矩形が実際に交差するか(x/y 両軸で判定)
function rectsIntersect(r1, r2) {
  return r1.x < r2.x + r2.w && r2.x < r1.x + r1.w
    && r1.y < r2.y + r2.h && r2.y < r1.y + r1.h;
}

test("[P2-4 修正] 既定幅(1200px)では2つ目の新規窓を次行に置き既置窓と重ねない", () => {
  // 旧実装は幅640固定の3列カスケードで、2列目が右端クランプ(544)を受け
  // 1つ目(16..656)と約60-110px 重なっていた。列数を幅から逆算する修正により
  // 並ばない場合は行送りに落ちる
  const app = makeApp({
    desktop: true,
    seedSlots: [{ id: "a", kind: "youtube", videoId: "jNQXAC9IVRw", audio: {}, rect: { x: 16, y: 16, w: 640, h: 394 } }],
  });
  app.sandbox.setFreeMode(true);
  const slot = app.sandbox.addSlot();
  const first = app.savedSlots()[0];
  assert.equal(rectsIntersect(slot.rect, first.rect), false,
    `2つ目(x=${slot.rect.x},y=${slot.rect.y}) が1つ目(x=16,y=16,w=640,h=394) と重ならない`);
});

test("[P2-4 修正] 広いキャンバスでは複数列に並べる(列数の逆算)", () => {
  const app = makeApp({ desktop: true });
  app.sandbox.setFreeMode(true);
  // 幅1330以上あれば640px+12px 間隔の2列が並び切る
  app.sandbox.document.getElementById("grid").clientWidth = 1400;
  const a = app.sandbox.addSlot();
  const b = app.sandbox.addSlot();
  assert.equal(a.rect.x, 16);
  assert.equal(b.rect.x, 16 + 640 + 12, "2つ目は2列目に置かれる");
  assert.equal(rectsIntersect(a.rect, b.rect), false);
});

// ── スナップ ─────────────────────────────────

test("snapZoneFor: 四隅・左右・上端のゾーン判定", () => {
  const app = makeApp();
  const z = app.sandbox.snapZoneFor;
  // innerWidth=1280, innerHeight=800, ツールバー下端=52, SNAP_EDGE=12
  assert.equal(z(5, 5), "tl");
  assert.equal(z(1275, 5), "tr");
  assert.equal(z(5, 795), "bl");
  assert.equal(z(1275, 795), "br");
  assert.equal(z(5, 400), "left");
  assert.equal(z(1275, 400), "right");
  assert.equal(z(640, 55), "top"); // y0+12=64 以内
  assert.equal(z(640, 400), null);
  assert.equal(z(13, 400), null); // 境界の外(12<=x)
});

test("snapViewportRect: 左右半分・全幅・四隅1/4の矩形計算", () => {
  const app = makeApp();
  const r = app.sandbox.snapViewportRect;
  // y0=60, w=1248, halfW=618, h=724, halfH=356
  jsonEq(r("left"), { x: 16, y: 60, width: 618, height: 724 });
  jsonEq(r("right"), { x: 646, y: 60, width: 618, height: 724 });
  jsonEq(r("top"), { x: 16, y: 60, width: 1248, height: 724 });
  jsonEq(r("tl"), { x: 16, y: 60, width: 618, height: 356 });
  jsonEq(r("br"), { x: 646, y: 428, width: 618, height: 356 });
});

test("applySnap: viewport 座標をキャンバス(slot.rect)座標へ変換", () => {
  const app = makeApp();
  const slot = { rect: {} };
  app.sandbox.applySnap(slot, "left");
  jsonEq(slot.rect, { x: 16, y: 60, w: 618, h: 724 }); // grid は (0,0)
});

// ── ドラッグ移動・リサイズ(ビュー非表示制約)────

function startDrag(app, id, { x, y, pid = 7, resize = false } = {}) {
  const dom = app.domSlot(id);
  const handle = resize ? dom.querySelector(".slot-grip") : dom.querySelector(".slot-bar");
  handle.fire("pointerdown", app.pointerEv({ clientX: x, clientY: y, pointerId: pid }));
  return dom;
}

test("ドラッグ移動: 矩形更新・保存・他窓ビューの非表示(hide)フラグ", async () => {
  const app = makeApp({
    desktop: true,
    seedSlots: [
      { id: "a", kind: "youtube", videoId: "jNQXAC9IVRw", audio: {}, rect: { x: 100, y: 100, w: 640, h: 394 } },
      { id: "b", kind: "twitch", channel: "shirone", audio: {}, rect: { x: 760, y: 100, w: 640, h: 394 } },
    ],
  });
  app.sandbox.setFreeMode(true);
  app.flushRaf();

  // 掴んだ瞬間: 掴んだ窓(a)以外は hide=true で送られる(WebContentsView が
  // 常に HTML の前面に来る制約への対応)
  startDrag(app, "a", { x: 200, y: 150 });
  let payload = app.ipc.sync.at(-1);
  assert.ok(payload, "同期IPCが送られた");
  const a1 = payload.list.find((i) => i.id === "a");
  const b1 = payload.list.find((i) => i.id === "b");
  assert.equal(a1.hide, false, "掴んだ窓は表示のまま");
  assert.equal(b1.hide, true, "他窓は一時非表示");

  // 移動: dx=+60, dy=+40
  const dom = app.domSlot("a");
  dom.fire("pointermove", app.pointerEv({ clientX: 260, clientY: 190 }));
  assert.equal(dom.style.left, "160px");
  assert.equal(dom.style.top, "140px");

  // 離す: 保存と、hide の解除(全窓のビューを戻す)
  dom.fire("pointerup", app.pointerEv({ clientX: 260, clientY: 190 }));
  payload = app.ipc.sync.at(-1);
  assert.equal(payload.list.every((i) => i.hide === false), true, "ドラッグ後は全窓表示");
  const savedA = app.savedSlots().find((s) => s.id === "a");
  assert.deepEqual({ x: savedA.rect.x, y: savedA.rect.y }, { x: 160, y: 140 });
});

test("グリップリサイズ: 最小サイズ 280x178 未満に縮まない", () => {
  const app = makeApp({
    desktop: true,
    seedSlots: [{ id: "a", kind: "youtube", videoId: "jNQXAC9IVRw", audio: {}, rect: { x: 100, y: 100, w: 640, h: 394 } }],
  });
  app.sandbox.setFreeMode(true);
  const dom = startDrag(app, "a", { x: 700, y: 480, resize: true });
  dom.fire("pointermove", app.pointerEv({ clientX: -300, clientY: -520 }));
  assert.equal(dom.style.width, "280px");
  assert.equal(dom.style.height, "178px");
  dom.fire("pointerup", app.pointerEv({ clientX: -300, clientY: -520 }));
  const saved = app.savedSlots().find((s) => s.id === "a");
  assert.deepEqual({ w: saved.rect.w, h: saved.rect.h }, { w: 280, h: 178 });
});

test("画面端ドラッグ: 左端でスナップし、ドロップで半分幅に吸い付く", () => {
  const app = makeApp({
    desktop: true,
    seedSlots: [{ id: "a", kind: "youtube", videoId: "jNQXAC9IVRw", audio: {}, rect: { x: 100, y: 100, w: 640, h: 394 } }],
  });
  app.sandbox.setFreeMode(true);
  const dom = startDrag(app, "a", { x: 300, y: 300, pid: 9 });
  dom.fire("pointermove", app.pointerEv({ clientX: 200, clientY: 320, pointerId: 9 }));
  dom.fire("pointermove", app.pointerEv({ clientX: 4, clientY: 340, pointerId: 9 })); // 左端
  dom.fire("pointerup", app.pointerEv({ clientX: 4, clientY: 340, pointerId: 9 }));
  assert.equal(dom.style.left, "16px");
  assert.equal(dom.style.width, "618px");
  const saved = app.savedSlots().find((s) => s.id === "a");
  assert.deepEqual(saved.rect, { x: 16, y: 60, w: 618, h: 724 });
});

// ── pushLayoutData(ビュー矩形の計算)─────────

test("pushLayoutData: 自由配置では FREE_GUT(14px) だけ内側に細める", () => {
  const app = makeApp({
    desktop: true,
    seedSlots: [{ id: "a", kind: "youtube", videoId: "jNQXAC9IVRw", audio: {} }],
  });
  app.sandbox.setFreeMode(true);
  app.slotEl("a").querySelector(".slot-stage").getBoundingClientRect =
    () => ({ x: 100, y: 200, left: 100, top: 200, width: 520, height: 300 });
  const [entry] = app.sandbox.pushLayoutData();
  jsonEq(entry.rect, { x: 100, y: 200, width: 506, height: 286 });
});

test("pushLayoutData: 幅2px未満のステージは送らない(=ビューが隠れる)", () => {
  const app = makeApp({
    desktop: true,
    seedSlots: [{ id: "a", kind: "youtube", videoId: "jNQXAC9IVRw", audio: {} }],
  });
  app.slotEl("a").querySelector(".slot-stage").getBoundingClientRect =
    () => ({ x: 0, y: 0, width: 1.5, height: 300 });
  assert.equal(app.sandbox.pushLayoutData().length, 0);
});

test("pushLayoutData: 編集中(_edit)のスロットは送らない", () => {
  const app = makeApp({
    desktop: true,
    seedSlots: [{ id: "a", kind: "youtube", videoId: "jNQXAC9IVRw", audio: {} }],
  });
  app.domSlot("a").querySelector(".slot-edit").fire("click", { target: makeEl("button") });
  app.flushRaf();
  assert.equal(app.sandbox.pushLayoutData().length, 0);
});

test("pushLayoutData: コメントパネルは動画幅の右30%(上限280px)を占有する", async () => {
  const app = makeApp({
    desktop: true,
    seedSlots: [{ id: "c", kind: "twitch", channel: "shirone", audio: {} }],
  });
  app.sandbox.setFreeMode(true);
  app.slotEl("c").querySelector(".slot-stage").getBoundingClientRect =
    () => ({ x: 100, y: 200, left: 100, top: 200, width: 520, height: 300 });
  app.domSlot("c").querySelector(".slot-chat").fire("click", { target: makeEl("button") });
  await new Promise((r) => setTimeout(r, 0));
  app.flushRaf();
  const [entry] = app.sandbox.pushLayoutData();
  // GUT 後の幅 506 → chatW=min(280, round(506*0.3))=152 → 506-152=354
  assert.equal(entry.rect.width, 354);
  const last = app.ipc.chatBounds.at(-1);
  jsonEq(last, { id: "c", rect: { x: 454, y: 200, width: 152, height: 286 } });
});

// ── Ctrl+ズームの CSS px→DIP 換算(P3-13)─────

test("[P3-13 修正] pushLayoutData は zoomFactor≠1 で CSS px を DIP へ換算する", () => {
  const app = makeApp({
    desktop: true,
    zoomFactor: 1.5,
    seedSlots: [{ id: "a", kind: "youtube", videoId: "jNQXAC9IVRw", audio: {} }],
  });
  app.slotEl("a").querySelector(".slot-stage").getBoundingClientRect =
    () => ({ x: 100, y: 200, left: 100, top: 200, width: 520, height: 300 });
  const [entry] = app.sandbox.pushLayoutData();
  // 旧実装は zoomFactor を見ずに CSS px をそのまま送り、Ctrl+ズーム中は
  // ビューの setBounds(DIP)と HTML の矩形がずれていた
  jsonEq(entry.rect, { x: 150, y: 300, width: 780, height: 450 });
});

test("[P3-13 修正] zoomFactor はコメントパネル(chatSetBounds)の矩形にも効く", async () => {
  const app = makeApp({
    desktop: true,
    zoomFactor: 2,
    seedSlots: [{ id: "c", kind: "twitch", channel: "shirone", audio: {} }],
  });
  app.sandbox.setFreeMode(true);
  app.slotEl("c").querySelector(".slot-stage").getBoundingClientRect =
    () => ({ x: 100, y: 200, left: 100, top: 200, width: 520, height: 300 });
  app.domSlot("c").querySelector(".slot-chat").fire("click", { target: makeEl("button") });
  await new Promise((r) => setTimeout(r, 0));
  app.sandbox.pushLayoutData();
  // CSS px では動画 506-152=354・パネル x=454,w=152,h=286 → 全て 2 倍で DIP へ
  const last = app.ipc.chatBounds.at(-1);
  jsonEq(last, { id: "c", rect: { x: 908, y: 400, width: 304, height: 572 } });
});

test("[P3-13] getZoomFactor が無い(旧 preload・Web 版)場合は 1 として従来どおり", () => {
  const app = makeApp({
    desktop: true,
    seedSlots: [{ id: "a", kind: "youtube", videoId: "jNQXAC9IVRw", audio: {} }],
  });
  assert.equal(app.sandbox.multiview.getZoomFactor, undefined);
  app.slotEl("a").querySelector(".slot-stage").getBoundingClientRect =
    () => ({ x: 100, y: 200, left: 100, top: 200, width: 520, height: 300 });
  const [entry] = app.sandbox.pushLayoutData();
  jsonEq(entry.rect, { x: 100, y: 200, width: 520, height: 300 });
});

test("setViewsHidden: モーダル表示中は即時(同期IPC)で hidden を送り、冪等", () => {
  const app = makeApp({
    desktop: true,
    seedSlots: [{ id: "a", kind: "youtube", videoId: "jNQXAC9IVRw", audio: {} }],
  });
  const before = app.ipc.sync.length;
  app.sandbox.multiviewSetViews(true);
  assert.equal(app.ipc.sync.at(-1).hidden, true);
  const count = app.ipc.sync.length;
  app.sandbox.multiviewSetViews(true); // 2回目は変化無し
  assert.equal(app.ipc.sync.length, count);
  app.sandbox.multiviewSetViews(false);
  assert.equal(app.ipc.sync.at(-1).hidden, false);
  assert.ok(app.ipc.sync.length > count);
  assert.equal(before >= 0, true);
});

// ── ライブ自動オープン・アーカイブ ────────────

test("open-live イベント: 自由配置では初期矩形が確保される", () => {
  const app = makeApp({
    desktop: true,
    seedSlots: [{ id: "a", kind: "youtube", videoId: "jNQXAC9IVRw", audio: {}, rect: { x: 16, y: 16, w: 640, h: 394 } }],
  });
  app.sandbox.setFreeMode(true);
  app.fireWin("multiview:open-live", {
    detail: { source: { kind: "twitch", channel: "shirone" } },
  });
  app.flushRaf();
  const opened = app.savedSlots().find((s) => s.kind === "twitch");
  assert.ok(opened, "スロットが追加された");
  assert.ok(opened.rect && Number.isFinite(opened.rect.x), "初期矩形が確保されている");
});

test("[P2-3 修正] openArchiveSlot は ensureFreeRect を呼ぶ(自由配置で矩形が確保されドラッグできる)", () => {
  const app = makeApp({
    desktop: true,
    seedSlots: [{ id: "a", kind: "youtube", videoId: "jNQXAC9IVRw", audio: {}, rect: { x: 16, y: 16, w: 640, h: 394 } }],
  });
  app.sandbox.setFreeMode(true);
  const slot = app.sandbox.openArchiveSlot({ kind: "youtube", videoId: "jNQXAC9IVRw" });
  // addSlot / open-live と同じく初期矩形が確保される
  // (旧実装は rect 未設定のまま .free の絶対配置に出て、ドラッグが
  //  slot.rect(undefined) への代入で TypeError になり移動もリサイズもできなかった)
  assert.ok(slot.rect && Number.isFinite(slot.rect.x), "初期矩形が確保されている");

  // ドラッグしても TypeError にならず移動できる
  const dom = app.domSlot(slot.id);
  dom.querySelector(".slot-bar").fire("pointerdown", app.pointerEv({ clientX: 200, clientY: 150, pointerId: 11 }));
  dom.fire("pointermove", app.pointerEv({ clientX: 260, clientY: 190, pointerId: 11 }));
  dom.fire("pointerup", app.pointerEv({ clientX: 260, clientY: 190, pointerId: 11 }));
  const saved = app.savedSlots().find((s) => s.id === slot.id);
  assert.ok(saved.rect, "ドラッグ後の矩形が保存される");
  assert.deepEqual({ x: saved.rect.x, y: saved.rect.y }, { x: slot.rect.x, y: slot.rect.y });
});

// ── 💬 コメントボタンのUI到達性(P3-5)─────────

test("[P3-5 修正] 💬(chatBtn) は YouTube スロットでも表示される(live_chat への到達性)", async () => {
  const app = makeApp({
    desktop: true,
    seedSlots: [
      { id: "yt", kind: "youtube", videoId: "jNQXAC9IVRw", audio: {} },
      { id: "tw", kind: "twitch", channel: "shirone", audio: {} },
      { id: "vod", kind: "twitch", video: "123456789", audio: {} },
    ],
  });
  // 実テンプレート(index.html)と同じく、clone 直後の chatBtn は hidden とする
  const tpl = app.sandbox.document.getElementById("slot-template");
  tpl.content.firstElementChild.cloneNode = () => {
    const el = makeEl("section");
    el.querySelector(".slot-chat").hidden = true;
    return el;
  };
  app.sandbox.renderAll();
  // 旧実装は Twitch チャンネル窓のみ表示(main 側・README に存在する YouTube live_chat
  // 機能がUIから到達不能だった)
  assert.equal(app.domSlot("yt").querySelector(".slot-chat").hidden, false, "YouTube は 💬 表示");
  assert.equal(app.domSlot("tw").querySelector(".slot-chat").hidden, false, "Twitch チャンネルは 💬 表示");
  assert.equal(app.domSlot("vod").querySelector(".slot-chat").hidden, true, "Twitch VOD は 💬 非表示のまま");
  // YouTube の 💬 押下は live_chat 購読へ kind:"youtube" で届く
  const chats = [];
  app.sandbox.multiview.chatSubscribe = async (id, payload) => { chats.push({ id, payload }); return { ok: true }; };
  app.domSlot("yt").querySelector(".slot-chat").fire("click", {});
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(chats.length, 1, "chatSubscribe が呼ばれた");
  jsonEq(chats[0].payload, { kind: "youtube", videoId: "jNQXAC9IVRw" });
});

// ── 同期パネルの長期待機(P3-11)───────────────

test("[P3-11 修正] 同期タイマーは 24.8 日超の待機でオーバーフローしない(上限分割)", () => {
  const app = makeApp({
    desktop: true,
    recordTimers: true,
    seedSlots: [{ id: "a", kind: "youtube", videoId: "jNQXAC9IVRw", audio: {}, syncStartTs: Math.floor(Date.now() / 1000) - 3600 }],
  });
  const pc = [];
  app.sandbox.multiview.playerCommand = (_id, func, _args) => { pc.push(func); return true; };
  // 目標時刻 = 約60日後(setTimeout の上限 2^31-1ms ≒ 24.8日 を大きく超える)
  const t = new Date(Date.now() + 60 * 86400_000);
  const p2 = (n) => String(n).padStart(2, "0");
  app.sandbox.document.getElementById("sync-target").value =
    `${t.getFullYear()}-${p2(t.getMonth() + 1)}-${p2(t.getDate())}T${p2(t.getHours())}:${p2(t.getMinutes())}:${p2(t.getSeconds())}`;
  const before = app.timers.length;
  app.sandbox.document.getElementById("sync-align").fire("click");
  // 旧実装は 60日 ≒ 5.2e9ms をそのまま渡し、オーバーフローで即時発火していた
  assert.ok(app.timers.length > before, "待機タイマーが登録された");
  assert.ok(app.timers.slice(before).every((x) => x.ms <= 2_147_483_647), "記録された遅延は全て 2^31-1 以下");
  // 分割されたタイマーを順に消化すると、最終的に seekTo/playVideo が1回ずつ走る
  for (let i = before; i < app.timers.length && !pc.length; i++) app.timers[i].fn();
  assert.deepEqual(pc, ["seekTo", "playVideo"], "消化の末に再生開始コマンドへ届く");
});

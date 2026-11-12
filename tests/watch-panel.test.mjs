// tests/watch-panel.test.mjs — 監視パネル(watch.js)の自動オープン抑止を Node の vm で実走
// 実行: node --test tests/
//
// watch.js はブラウザ向け(IIFE)のため、最小の DOM/localStorage/fetch スタブを備えた
// vm サンドボックスで読み込む。poll() を手動で回してライブ開始(false→true)を起こし、
// alreadyOpen の判定(全プロファイル走査)を検証する。ネットワーク外部は使わない。

"use strict";

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import path from "node:path";

const SRC = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "watch.js"), "utf8");

// vm コンテキスト内のオブジェクトはプロトタイプが別レルムのため deepStrictEqual が
// 落ちる。JSON 文字列比較で値のみ検証する(app-logic.test.mjs と同じ方針)
const jsonEq = (actual, expected, msg) =>
  assert.equal(JSON.stringify(actual), JSON.stringify(expected), msg);

// ── DOM スタブ(app-logic.test.mjs と同じ方針の最小構成)──

function makeEl() {
  const el = {
    style: {},
    dataset: {},
    hidden: false,
    checked: false,
    disabled: false,
    value: "",
    textContent: "",
    className: "",
    title: "",
    children: [],
    classList: { toggle() { }, add() { }, remove() { }, contains() { return false; } },
    __listeners: {},
    addEventListener(type, fn) { (el.__listeners[type] ??= []).push(fn); },
    removeEventListener() { },
    append(...n) { el.children.push(...n); },
    appendChild(n) { el.children.push(n); return n; },
    remove() { },
    replaceChildren(...n) { el.children = n; },
    focus() { },
  };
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
  };
}

// ── watch.js を読み込んだサンドボックス ─────────
// opts.seed: localStorage の初期状態(Map)。opts.profile: ?p= の値

function makeWatch({ seed = new Map(), profile = "" } = {}) {
  const events = [];   // window.dispatchEvent の記録(open-live)
  const toasts = [];   // window.mvToast の記録
  let pollFn = null;   // setInterval に渡された関数
  let liveItems = [];  // /api/live-check の応答差し替え用

  const sandbox = {
    console,
    URL, URLSearchParams, Date, Math, JSON, Number, Array, RegExp,
    setInterval: (fn) => { pollFn = fn; return 1; },
    clearInterval() { },
    setTimeout, clearTimeout,
    addEventListener() { },
    removeEventListener() { },
    dispatchEvent: (ev) => { events.push(ev); return true; },
    CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    location: { search: profile ? `?p=${profile}` : "" },
    navigator: {},
    fetch: async (url) => {
      if (String(url).startsWith("/api/live-check")) {
        return { ok: true, json: async () => ({ items: liveItems }) };
      }
      return { ok: true, json: async () => ({ list: [] }) };
    },
    localStorage: makeLS(seed),
    sessionStorage: makeLS(new Map()),
  };
  sandbox.window = sandbox;
  sandbox.mvToast = (m) => toasts.push(m);

  const els = new Map();
  sandbox.document = {
    getElementById(id) {
      if (!els.has(id)) els.set(id, makeEl());
      return els.get(id);
    },
    createElement: () => makeEl(),
    createTextNode: (t) => ({ textContent: t }),
  };
  // 監視パネルの実 HTML と同じく初期状態は閉じている(renderList を経由させない)
  sandbox.document.getElementById("watch-backdrop").hidden = true;

  vm.runInNewContext(SRC, sandbox, { filename: "watch.js" });

  return {
    sandbox,
    events,
    toasts,
    set liveItems(v) { liveItems = v; },
    get pollFn() { return pollFn; },
    // poll() は async。マイクロタスクが切れるまで待って完了を保証する
    runPoll: async () => { await pollFn(); },
  };
}

// ライブ開始の遷移を作る: 1回目は offline、2回目で live=true になる
const ITEM = { id: "w1", kind: "twitch", channel: "shirone", label: "shirone" };

test("[P3-14 修正] 他プロファイル(他ウィンドウ)で開いている配信は自動オープンしない", async () => {
  // 窓 p=2 のスロット一覧だけが当該チャンネルを持つ。旧実装は自プロファイル
  // (default)の localStorage しか見ず、既定窓の自動オープンで二重に開いていた
  const seed = new Map([
    ["multiview.2.slots.v2", JSON.stringify([{ id: "x1", kind: "twitch", channel: "shirone", audio: {} }])],
  ]);
  const w = makeWatch({ seed });
  w.liveItems = [{ ...ITEM, live: false }];
  await w.runPoll();
  w.liveItems = [{ ...ITEM, live: true }];
  await w.runPoll();
  assert.equal(w.events.filter((e) => e.type === "multiview:open-live").length, 0,
    "open-live は発火しない");
  assert.equal(w.toasts.length, 0, "トーストも出ない(alreadyOpen は continue の前段)");
});

test("[P3-14] 自プロファイルで開いている場合も従来どおり抑止される(回帰)", async () => {
  const seed = new Map([
    ["multiview.default.slots.v2", JSON.stringify([{ id: "d1", kind: "twitch", channel: "shirone", audio: {} }])],
  ]);
  const w = makeWatch({ seed });
  w.liveItems = [{ ...ITEM, live: false }];
  await w.runPoll();
  w.liveItems = [{ ...ITEM, live: true }];
  await w.runPoll();
  assert.equal(w.events.filter((e) => e.type === "multiview:open-live").length, 0);
});

test("[P3-14] どこにも開いていなければ配信開始で開く(対照)", async () => {
  const w = makeWatch({ seed: new Map() });
  w.liveItems = [{ ...ITEM, live: false }];
  await w.runPoll();
  w.liveItems = [{ ...ITEM, live: true }];
  await w.runPoll();
  const opened = w.events.filter((e) => e.type === "multiview:open-live");
  assert.equal(opened.length, 1, "open-live が1回発火");
  jsonEq(opened[0].detail.source, { kind: "twitch", channel: "shirone" });
  assert.ok(w.toasts.some((t) => t.includes("配信開始")), "配信開始のトースト");
});

test("[P3-14] 壊れた JSON のプロファイルキーは読み飛ばす(1つの不良で全体が無効にならない)", async () => {
  const seed = new Map([
    ["multiview.2.slots.v2", "{broken json"],
    ["multiview.3.slots.v2", JSON.stringify([{ id: "x3", kind: "twitch", channel: "shirone", audio: {} }])],
  ]);
  const w = makeWatch({ seed });
  w.liveItems = [{ ...ITEM, live: false }];
  await w.runPoll();
  w.liveItems = [{ ...ITEM, live: true }];
  await w.runPoll();
  assert.equal(w.events.filter((e) => e.type === "multiview:open-live").length, 0,
    "p=3 で開いているため抑止される(p=2 の壊れた JSON は無視)");
});

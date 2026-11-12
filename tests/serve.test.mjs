// tests/serve.test.mjs — 内蔵サーバ(serve.mjs)のHTTP実走テスト
// 実行: node --test tests/
// 注意: 監視リスト(data/watch.json)を汚さないよう、書き込みを伴うAPI
// (POST /api/watch の成功系)は実行しない。ネットワーク外部は使わない。

"use strict";

import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { startServer } from "../scripts/serve.mjs";
import { WatchManager } from "../scripts/watch-core.mjs";

let server, port, base;

test.before(async () => {
  ({ server, port } = await startServer(0));
  base = `http://127.0.0.1:${port}`;
});

test.after(() => new Promise((resolve) => server.close(resolve)));

test("GET / は index.html を text/html で返す", async () => {
  const res = await fetch(base + "/");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /text\/html/);
  const body = await res.text();
  assert.match(body, /<title>Multiview<\/title>/);
});

test("静的ファイルの MIME タイプ(.js/.css/.mjs)", async () => {
  assert.match((await fetch(base + "/app.js")).headers.get("content-type"), /javascript/);
  assert.match((await fetch(base + "/style.css")).headers.get("content-type"), /text\/css/);
  assert.match((await fetch(base + "/scripts/serve.mjs")).headers.get("content-type"), /javascript/);
});

test("ETag: If-None-Match で 304 を返す", async () => {
  const r1 = await fetch(base + "/index.html");
  const etag = r1.headers.get("etag");
  assert.ok(etag);
  const r2 = await fetch(base + "/index.html", { headers: { "If-None-Match": etag } });
  assert.equal(r2.status, 304);
});

test("存在しないファイルは 404", async () => {
  assert.equal((await fetch(base + "/no-such-file.txt")).status, 404);
});

test("パストラバーサル(エンコード済み親ディレクトリ ..%2f)は 403 で拒否される", async () => {
  // %2f はURLパーサで区切りと見なされないためデコード後に "../../" となり、
  // サーバの ROOT 外出チェックに到達して 403 になる
  const res = await fetch(base + "/..%2f..%2fAGENTS.md");
  assert.equal(res.status, 403);
});

test("パストラバーサル(バックスラッシュ %5c)も 403 で拒否される", async () => {
  const res = await fetch(base + "/..%5c..%5cAGENTS.md");
  assert.equal(res.status, 403);
});

test("%2e%2e は URL パーサがドット区間へ正規化するため ROOT 外へ出ない(404)", async () => {
  // WHATWG URL は %2e を "." として扱いパスを折り畳むため、リクエストは
  // "/AGENTS.md"(ROOT 内・存在せず)として到達する。脱出しないことを確認するテスト
  const res = await fetch(base + "/%2e%2e/%2e%2e/AGENTS.md");
  assert.equal(res.status, 404);
});

test("API: GET /api/watch は監視リスト(JSON)を返す(読み取り専用)", async () => {
  const res = await fetch(base + "/api/watch");
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(Array.isArray(data.list), true);
});

test("API: 不正な JSON の POST /api/watch は 400(リストは書き換えない)", async () => {
  const res = await fetch(base + "/api/watch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{not json",
  });
  assert.equal(res.status, 400);
});

test("API: 存在しない ID の DELETE は 404", async () => {
  const res = await fetch(base + "/api/watch?id=00000000-0000-0000-0000-000000000000", { method: "DELETE" });
  assert.equal(res.status, 404);
});

test("API: 不明なエンドポイントは 404", async () => {
  assert.equal((await fetch(base + "/api/unknown")).status, 404);
});

test("API: /api/status は 200(デスクトップ情報は無いので null)", async () => {
  const res = await fetch(base + "/api/status");
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.desktop, null);
});

// ── WatchManager の共有(P3-8)─────────────────
// デスクトップ版は main の WatchManager を startServer へ注入して使う。
// 旧実装は serve 内蔵の別インスタンスが API を処理するため、API 経由の追加が
// main 側(監視・IPC)のリストに再起動まで反映されなかった

test("[P3-8 修正] opts.watch で注入した WatchManager を API が共有する", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mv-serve-watch-"));
  const wm = new WatchManager(path.join(dir, "watch.json"), crypto);
  const { server, port } = await startServer(0, { watch: wm });
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/watch`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://www.twitch.tv/kenki521" }),
    });
    assert.equal(res.status, 200);
    // 注入したインスタンス(=main 側の監視が使う分)のリストに直接入る
    assert.equal(wm.list.length, 1);
    assert.equal(wm.list[0].channel, "kenki521");
    // GET も注入インスタンスのリストを返す(別ファイルの data/watch.json を見ない)
    const data = await (await fetch(`http://127.0.0.1:${port}/api/watch`)).json();
    assert.equal(data.list.length, 1);
    assert.equal(data.list[0].channel, "kenki521");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(dir, { recursive: true, force: true });
  }
});

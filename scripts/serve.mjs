// scripts/serve.mjs — node 標準モジュールのみの静的サーバ + ライブ監視 API(Web 版)
// 使い方: node scripts/serve.mjs [ポート番号] (既定 8813。--port 9000 形式も可)
// Twitch embed は parent=hostname 指定が必須のため file:// 直接オープンでは動かない。
// 必ずこのサーバ経由で開くこと。監視ロジック本体は watch-core.mjs(Electron 版と共有)。
//
// API(すべて 127.0.0.1 からのアクセスのみに応答):
//   GET    /api/watch       監視チャンネル一覧
//   POST   /api/watch       監視追加 {url: "https://youtube.com/@handle" など}
//   DELETE /api/watch?id=   監視削除
//   GET    /api/live-check  ライブ状態(60秒キャッシュ。空きがあれば各チャンネルを再チェック)

import crypto from "node:crypto";
import http from "node:http";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WatchManager } from "./watch-core.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATA_DIR = path.join(ROOT, "data");
const WATCH_FILE = path.join(DATA_DIR, "watch.json");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};

// サーバ構築。デスクトップ版(Electron)からも使うため port=0(ランダム)を許す。
// opts.status は /api/status に追加情報を返す関数(デスクトップ版が窓の状態を公開するのに使う)。
// opts.watch は呼び出し元が持つ WatchManager。渡された場合はそれを使う(未指定の
// Web 版単体では従来どおりここで作る)。main 側と別インスタンスを二重持ちすると
// API 経由の追加・削除が main の監視・IPC に反映されず再起動まで乖離する
// (パッケージ版では userData と data/ の別ファイルを見てしまう問題もあった)
// 戻り値: { server, port }
export async function startServer(port = 8813, opts = {}) {
  const watch = opts.watch ?? new WatchManager(WATCH_FILE, crypto);
  await watch.load();

  function json(res, code, obj) {
    const body = JSON.stringify(obj);
    res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" });
    res.end(body);
  }

  async function readBody(req) {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    return Buffer.concat(chunks).toString("utf8");
  }

  async function handleApi(req, res, url) {
    const route = url.pathname;
    if (route === "/api/watch" && req.method === "GET") {
      return json(res, 200, { list: watch.list });
    }
    if (route === "/api/watch" && req.method === "POST") {
      let body;
      try { body = JSON.parse(await readBody(req)); } catch { return json(res, 400, { error: "bad json" }); }
      const result = await watch.add(body?.url);
      return json(res, result.error ? 400 : 200, result);
    }
    if (route === "/api/watch" && req.method === "DELETE") {
      const list = await watch.remove(url.searchParams.get("id"));
      if (!list) return json(res, 404, { error: "not found" });
      return json(res, 200, { list });
    }
  if (route === "/api/live-check" && req.method === "GET") {
    return json(res, 200, await watch.check());
  }
  if (route === "/api/status" && req.method === "GET") {
    return json(res, 200, { desktop: typeof opts.status === "function" ? opts.status() : null });
  }
  // 外部からの窓セット命令(デスクトップ版のみ)。body: { slots: [{kind, videoId|channel}] }
  // 既存窓を全て閉じて指定の窓を開く(renderer の localStorage も main が更新する)。
  // ループバック listen のため外部からは届かない(自機の自動化用)
  if (route === "/api/set-slots" && req.method === "POST" && typeof opts.setSlots === "function") {
    let body;
    try { body = JSON.parse(await readBody(req)); } catch { return json(res, 400, { error: "bad json" }); }
    if (!Array.isArray(body?.slots)) return json(res, 400, { error: "slots array required" });
    const result = await opts.setSlots(body.slots);
    return json(res, result?.error ? 400 : 200, result ?? {});
  }
  return json(res, 404, { error: "unknown api" });
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${req.headers.host ?? "localhost"}`);
      if (url.pathname.startsWith("/api/")) {
        // API は自機からのみ。LAN の他端末からは拒否
        const addr = req.socket.remoteAddress ?? "";
        if (addr !== "127.0.0.1" && addr !== "::1" && addr !== "::ffff:127.0.0.1") {
          return json(res, 403, { error: "forbidden" });
        }
        return await handleApi(req, res, url);
      }
      const pathname = decodeURIComponent(url.pathname);
      const rel = pathname === "/" ? "index.html" : pathname.slice(1);

      // パストラバーサル対策: ROOT の外へ出るパスは拒否
      const filePath = path.normalize(path.join(ROOT, rel));
      if (filePath !== ROOT && !filePath.startsWith(ROOT + path.sep)) {
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("403 Forbidden");
        return;
      }

      const data = await fs.readFile(filePath);
      const etag = '"' + crypto.createHash('md5').update(data).digest('hex') + '"';
      const type = MIME[path.extname(filePath).toLowerCase()] ?? "application/octet-stream";
      if (req.headers["if-none-match"] === etag) {
        res.writeHead(304, { ETag: etag });
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": type, "Content-Length": data.length, "Cache-Control": "no-cache", ETag: etag });
      res.end(data);
    } catch {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("404 Not Found");
    }
  });

  // API を持つためループバックのみで listen する
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      resolve({ server, port: server.address().port });
    });
  });
}

// 直接実行されたときだけ CLI として動く(Electron からの import では listen しない)
const thisFile = fileURLToPath(import.meta.url);
const invoked = process.argv[1] && path.resolve(process.argv[1]);
if (invoked === thisFile) {
  const args = process.argv.slice(2);
  const flagIdx = args.indexOf("--port");
  const port = flagIdx >= 0
    ? Number(args[flagIdx + 1])
    : Number(args[0]) || 8813;
  startServer(port).then(({ port }) => {
    console.log(`multiview: http://localhost:${port}/`);
  });
}

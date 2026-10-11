// scripts/serve.mjs — node 標準モジュールのみの静的サーバ
// 使い方: node scripts/serve.mjs [ポート番号] (既定 8813。--port 9000 形式も可)
// Twitch embed は parent=hostname 指定が必須のため file:// 直接オープンでは動かない。
// 必ずこのサーバ経由で開くこと。

import crypto from "node:crypto";
import http from "node:http";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const args = process.argv.slice(2);
const flagIdx = args.indexOf("--port");
const port = flagIdx >= 0
  ? Number(args[flagIdx + 1])
  : Number(args[0]) || 8813;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host ?? "localhost"}`);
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

server.listen(port, () => {
  console.log(`multiview: http://localhost:${port}/`);
});

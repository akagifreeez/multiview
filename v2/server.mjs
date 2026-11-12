// server.mjs — 静的配信 + /api/status のみの内蔵サーバ。
// file:// で読むと YouTube embed がエラー153になるため 127.0.0.1 の HTTP で読ませる。
// v1 の serve.mjs と違い監視 API は持たない(監視は Phase 4 で IPC 経由にする)。
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

export async function startServer(port, opts = {}) {
  const server = http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url, `http://127.0.0.1:${port}`);
      if (u.pathname === "/api/status") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, ...(opts.status?.() ?? {}) }));
        return;
      }
      // ルートはコントロール窓のページ。パスは v2 ディレクトリ内に閉じる
      let rel = u.pathname === "/" ? "/control/index.html" : u.pathname;
      rel = path.normalize(rel).replace(/^([/\\])+/, "");
      const file = path.join(ROOT, rel);
      if (!file.startsWith(ROOT)) {
        res.writeHead(403);
        res.end();
        return;
      }
      const body = await fs.readFile(file);
      res.writeHead(200, { "content-type": MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream" });
      res.end(body);
    } catch {
      res.writeHead(404);
      res.end("not found");
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return { server, port };
}

// scripts/serve.mjs — node 標準モジュールのみの静的サーバ + ライブ監視 API
// 使い方: node scripts/serve.mjs [ポート番号] (既定 8813。--port 9000 形式も可)
// Twitch embed は parent=hostname 指定が必須のため file:// 直接オープンでは動かない。
// 必ずこのサーバ経由で開くこと。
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

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATA_DIR = path.join(ROOT, "data");
const WATCH_FILE = path.join(DATA_DIR, "watch.json");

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

const UA = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  "Accept-Language": "ja,en;q=0.8",
};

// ── 監視リストの永続化 ───────────────────────

async function loadWatch() {
  try {
    const raw = JSON.parse(await fs.readFile(WATCH_FILE, "utf8"));
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

function saveWatch(list) {
  return fs.mkdir(DATA_DIR, { recursive: true }).then(() =>
    fs.writeFile(WATCH_FILE, JSON.stringify(list, null, 2), "utf8"));
}

let watchList = await loadWatch();

// チャンネルURL(@handle / /channel/UC… / twitch チャンネル)を解釈する
function parseWatchTarget(text) {
  const s = String(text ?? "").trim();
  if (!s) return null;
  let m = s.match(/youtube\.com\/channel\/(UC[\w-]{22})/);
  if (m) return { kind: "youtube", channelId: m[1], label: m[1] };
  m = s.match(/youtube\.com\/@([\w.\-]+)/);
  if (m) return { kind: "youtube", handle: m[1], label: "@" + m[1] };
  m = s.match(/^@([\w.\-]+)$/);
  if (m) return { kind: "youtube", handle: m[1], label: "@" + m[1] };
  m = s.match(/twitch\.tv\/([A-Za-z0-9_]{3,25})/);
  if (m) return { kind: "twitch", channel: m[1].toLowerCase(), label: m[1].toLowerCase() };
  if (/^[A-Za-z0-9_]{3,25}$/.test(s)) return { kind: "twitch", channel: s.toLowerCase(), label: s.toLowerCase() };
  return null;
}

// ── ライブ判定 ───────────────────────────────
// 2026-10-11 実データで検証済みの経路:
//   YouTube: RSS の最新動画ページに itemprop="isLiveBroadcast" content="True" が出れば配信中
//            (VOD ではこの meta が存在しない。シグナルは HTML の ~770KB 位置に出るため 900KB まで読む)
//   Twitch:  公式 Web と同じ GQL API(公開 Client-Id)。user.stream が null でなければ配信中

async function fetchWithTimeout(url, opts = {}, ms = 10000) {
  return fetch(url, { ...opts, signal: AbortSignal.timeout(ms) });
}

// handle(@xxx) から channelId(UC…)を 1 回だけ解決して保存する。
// canonical リンク(チャンネル自身の /channel/UC… URL)が最も確実。
// HTML 中の "channelId" は最初の出現がサブコンテンツ側を指すことがあるため使わない。
async function resolveChannelId(item) {
  const res = await fetchWithTimeout(`https://www.youtube.com/@${item.handle}`, { headers: UA });
  const text = await res.text();
  const m = text.match(/<link rel="canonical" href="[^"]*\/channel\/(UC[\w-]{22})"/)
    ?? text.match(/"externalId":"(UC[\w-]{22})"/);
  if (!m) return false;
  item.channelId = m[1];
  await saveWatch(watchList);
  return true;
}

async function ytVideoIsLive(videoId) {
  const res = await fetchWithTimeout(`https://www.youtube.com/watch?v=${videoId}`, { headers: UA }, 15000);
  if (!res.ok || !res.body) return false;
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  try {
    while (buf.length < 900_000) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const m = buf.match(/itemprop="isLiveBroadcast"\s+content="([^"]+)"/);
      if (m) return m[1].toLowerCase() === "true";
    }
  } finally {
    try { await reader.cancel(); } catch { /* 既に閉じている */ }
  }
  return false;
}

async function checkYouTube(item) {
  if (!item.channelId) {
    try {
      if (!(await resolveChannelId(item))) return { live: null };
    } catch {
      return { live: null };
    }
  }
  try {
    const res = await fetchWithTimeout(`https://www.youtube.com/feeds/videos.xml?channel_id=${item.channelId}`, { headers: UA });
    if (!res.ok) return { live: null };
    const xml = await res.text();
    const ids = [...xml.matchAll(/<yt:videoId>([\w-]{11})<\/yt:videoId>/g)].map(m => m[1]).slice(0, 3);
    for (const id of ids) {
      if (await ytVideoIsLive(id)) return { live: true, videoId: id };
    }
    return { live: false };
  } catch {
    return { live: null };
  }
}

async function checkTwitch(item) {
  try {
    // item.channel は parseWatchTarget で [a-z0-9_] に制限済みなのでクエリ埋め込みは安全
    const res = await fetchWithTimeout("https://gql.twitch.tv/gql", {
      method: "POST",
      headers: { ...UA, "Client-Id": "kimne78kx3ncx6brgo4mv6wki5h1ko", "Content-Type": "application/json" },
      body: JSON.stringify({ query: `{ user(login: "${item.channel}") { login stream { id } } }` }),
    }, 15000);
    if (!res.ok) return { live: null };
    const data = await res.json();
    return { live: !!data?.data?.user?.stream };
  } catch {
    return { live: null };
  }
}

// 60秒キャッシュ。同時に複数ウィンドウから呼ばれてもチェックは1回だけ走らせる
let liveCache = { items: null, checkedAt: 0 };
let checking = null;

async function liveCheck() {
  if (liveCache.items && Date.now() - liveCache.checkedAt < 60_000) return liveCache;
  if (!checking) {
    checking = (async () => {
      const items = [];
      for (const item of watchList) {
        const r = item.kind === "youtube" ? await checkYouTube(item) : await checkTwitch(item);
        items.push({
          id: item.id,
          kind: item.kind,
          label: item.label,
          channel: item.kind === "youtube" ? (item.handle ? "@" + item.handle : item.channelId) : item.channel,
          ...r,
        });
      }
      liveCache = { items, checkedAt: Date.now() };
      checking = null;
    })();
  }
  await checking;
  return liveCache;
}

// ── API ルーティング ─────────────────────────

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
}

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" });
  res.end(body);
}

async function handleApi(req, res, url) {
  const route = url.pathname;
  if (route === "/api/watch" && req.method === "GET") {
    return json(res, 200, { list: watchList });
  }
  if (route === "/api/watch" && req.method === "POST") {
    let body;
    try { body = JSON.parse(await readBody(req)); } catch { return json(res, 400, { error: "bad json" }); }
    const target = parseWatchTarget(body?.url);
    if (!target) return json(res, 400, { error: "対応していない URL です。YouTube のチャンネル URL(@handle または /channel/UC…)か Twitch のチャンネル URL を指定してください。" });
    const dup = watchList.find(w =>
      (target.kind === "youtube" && w.kind === "youtube" && (w.channelId && w.channelId === target.channelId || w.handle && w.handle === target.handle))
      || (target.kind === "twitch" && w.kind === "twitch" && w.channel === target.channel));
    if (dup) return json(res, 200, { list: watchList, duplicate: dup.id });
    const item = { id: crypto.randomUUID(), ...target };
    watchList.push(item);
    await saveWatch(watchList);
    liveCache = { items: null, checkedAt: 0 }; // 追加されたものをすぐ反映させる
    return json(res, 200, { list: watchList, added: item.id });
  }
  if (route === "/api/watch" && req.method === "DELETE") {
    const id = url.searchParams.get("id");
    const before = watchList.length;
    watchList = watchList.filter(w => w.id !== id);
    if (watchList.length === before) return json(res, 404, { error: "not found" });
    await saveWatch(watchList);
    liveCache = { items: null, checkedAt: 0 };
    return json(res, 200, { list: watchList });
  }
  if (route === "/api/live-check" && req.method === "GET") {
    const cache = await liveCheck();
    return json(res, 200, cache);
  }
  return json(res, 404, { error: "unknown api" });
}

// ── 静的配信 ─────────────────────────────────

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
server.listen(port, "127.0.0.1", () => {
  console.log(`multiview: http://localhost:${port}/`);
});

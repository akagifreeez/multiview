// adblock-main.mjs — adblock エンジンの配線(v1 main.mjs から移植)。
// EasyList+ABPJF のパターンブロック + 従来のドメインブロック + YouTube の
// videoplayback から ctier を落とすリライト(広告セグメントスキップ・ベストエフォート)。
import { createRequire } from "node:module";
import fs from "node:fs/promises";
import path from "node:path";

const require = createRequire(import.meta.url);
const { AdblockEngine } = require("./adblock.cjs");

// 生成広告・計測ドメイン。YouTube 本体(googlevideo.com)と同じ CDN から配られる広告は
// ドメインでは区別できないため、videoplayback リライトで対応する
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

const FILTER_SOURCES = [
  "https://easylist.to/easylist/easylist.txt",
  "https://raw.githubusercontent.com/k2jp/abp-japanese-filters/master/abpjf.txt",
];

export function createAdblock({ ses, filtersDir, log, onMediaUrl }) {
  const FILTERS_MAX_AGE = 24 * 60 * 60 * 1000;
  const adblock = new AdblockEngine();
  let ready = false;
  let blockedCount = 0;

  async function downloadFilters() {
    await fs.mkdir(filtersDir, { recursive: true });
    let combined = "";
    for (const url of FILTER_SOURCES) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(30000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        combined += (await res.text()) + "\n";
      } catch (e) {
        log?.("filter download failed:", url.slice(0, 60), e.message);
      }
    }
    if (!combined) throw new Error("no filter list downloaded");
    await fs.writeFile(path.join(filtersDir, "combined.txt"), combined, "utf8");
    await fs.writeFile(path.join(filtersDir, "updated-at"), String(Date.now()), "utf8");
    return combined;
  }

  async function loadFilters(force = false) {
    const stampFile = path.join(filtersDir, "updated-at");
    const cacheFile = path.join(filtersDir, "combined.txt");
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
          log?.("adblock filters unavailable (domain block only)");
          return false;
        }
      }
    }
    const n = adblock.loadFromText(text);
    ready = true;
    log?.(`adblock filters loaded (${n} rules, version ${adblock.listVersion})`);
    return true;
  }

  function install() {
    ses.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*"] }, (details, callback) => {
      const url = details.url;
      // 動画データ(googlevideo)の要求を記録する。YouTube 窓がこれを読まないまま
      // 一定時間経ったら embed が死んでいる(エラー153など)ので watch ページへ
      // 切り替える判定に使う(main に渡す)
      if (url.includes("googlevideo.com") && details.webContentsId) {
        onMediaUrl?.(details.webContentsId);
      }
      // EasyList パターンマッチ(ロード済みなら常に評価)
      if (ready) {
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

  return {
    install,
    loadFilters,
    get blockedCount() {
      return blockedCount;
    },
    get ready() {
      return ready;
    },
  };
}

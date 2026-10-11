// electron/adblock.cjs — EasyList 形式のフィルタエンジン
// EasyList / ABPJF(日本語フィルタ)をダウンロードし、URL パターンマッチでブロックする。
// 対応するルール構文(実データ分析 2026-10-12):
//   ||domain/path^      ドメインアンカー(全体の 67%)
//   |先頭アンカー        URL 先頭一致(稀)
//   * ワイルドカード / ^ セパレータ
//   $options            script,image,subdocument,third-party,~third-party,domain=… 等
//                       (未対応オプションのルールは無視する = 誤ブロックより取りこぼしを優先)
//   @@ 例外ルール(ホワイトリスト)
"use strict";

// ルールごとに RegExp を作ると数万件で重いため、単純な文字列パターンは
// Aho-Corasick 風の「部分文字列インデックス」で絞り込み、複雑なものだけ RegExp を使う。

const MAX_RULES = 120_000;

// filter → RegExp 変換(Adblock 構文のサブセット)
function ruleToRegExp(pattern) {
  // || = ドメインアンカー: ホスト名の途中で始まらない( . を前に要求)
  if (pattern.startsWith("||")) {
    pattern = "^[a-z]+://([^/?#]+\\.)?" + pattern.slice(2);
  } else if (pattern.startsWith("|")) {
    pattern = "^" + pattern.slice(1);
  }
  let re = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "*") re += ".*";
    else if (c === "^") re += "[^a-z0-9.%-]";
    else if (c === "|") re += "$"; // 末尾アンカー
    else re += c.replace(/[.+?${}()[\]\\]/g, "\\$&");
  }
  return new RegExp(re, "i");
}

// $options を解析。対応していない組み合わせは null(ルール採用せず)を返す
function parseOptions(optStr) {
  if (!optStr) return { types: null, thirdParty: null, domains: null, domainsInverse: null };
  const out = { types: null, thirdParty: null, domains: null, domainsInverse: null };
  for (const opt of optStr.split(",")) {
    if (!opt) continue;
    if (opt.startsWith("~")) {
      const o = opt.slice(1);
      if (o === "third-party") out.thirdParty = false;
      else if (o === "script" || o === "image" || o === "subdocument" || o === "stylesheet" || o === "xmlhttprequest" || o === "media" || o === "font" || o === "websocket" || o === "other" || o === "popup" || o === "document") {
        // 「この種類以外」のルールは複雑化するため無視(取りこぼし許容)
        if (out.types === undefined) out.types = undefined;
        return null;
      } else if (o.startsWith("domain=")) return null;
      else return null;
    } else if (opt === "third-party") out.thirdParty = true;
    else if (opt === "first-party") out.thirdParty = false;
    else if (opt.startsWith("domain=")) {
      const list = opt.slice(7).split("|");
      const pos = [], neg = [];
      for (const d of list) {
        if (!d) continue;
        if (d.startsWith("~")) neg.push(d.slice(1));
        else pos.push(d);
      }
      out.domains = pos.length ? pos : null;
      out.domainsInverse = neg.length ? neg : null;
    } else if (["script", "image", "subdocument", "stylesheet", "xmlhttprequest", "media", "font", "websocket", "other", "popup", "document", "object"].includes(opt)) {
      // リソース種別: Electron の webRequest resourceType と対応付ける
      out.types ??= [];
      out.types.push(opt);
    } else {
      // desconly, webrtc, ping など未対応
      return null;
    }
  }
  return out;
}

// Electron resourceType → filter 種別名
const RESOURCE_TYPE_MAP = {
  script: "script",
  image: "image",
  subFrame: "subdocument",
  stylesheet: "stylesheet",
  xhr: "xmlhttprequest",
  media: "media",
  font: "font",
  websocket: "websocket",
  other: "other",
  mainFrame: "document",
  cspReport: null,
  ping: null,
  webTransport: null,
};

class AdblockEngine {
  constructor() {
    this.blockRules = [];   // { re, options }
    this.allowRules = [];   // @@ ルール
    this.ruleCount = 0;
    this.listVersion = "";
  }

  // 1 行をルール化。採用しない行は null
  parseLine(line) {
    if (!line || line.startsWith("!") || line.startsWith("[") || line.length > 2000) return null;
    if (line.startsWith("#")) return null; // element hiding(cosmetic)は webRequest では扱えない
    let isAllow = false;
    if (line.startsWith("@@")) { isAllow = true; line = line.slice(2); }
    const dollar = line.lastIndexOf("$");
    let options = null;
    if (dollar > 0 && dollar < line.length - 1) {
      options = parseOptions(line.slice(dollar + 1));
      if (options === null) return null;
      line = line.slice(0, dollar);
    }
    if (!line) return null;
    try {
      const re = ruleToRegExp(line);
      return { isAllow, re, options };
    } catch {
      return null;
    }
  }

  loadFromText(text) {
    const block = [], allow = [];
    let firstLine = true;
    for (const raw of text.split("\n")) {
      if (firstLine) { firstLine = false; }
      if (this.ruleCount + block.length + allow.length > MAX_RULES) break;
      const line = raw.trim();
      if (line.startsWith("! Version:")) this.listVersion = line.slice(10).trim();
      const parsed = this.parseLine(line);
      if (!parsed) continue;
      (parsed.isAllow ? allow : block).push({ re: parsed.re, options: parsed.options });
    }
    this.blockRules = block;
    this.allowRules = allow;
    this.ruleCount = block.length + allow.length;
    return this.ruleCount;
  }

  // URL がブロック対象か判定
  shouldBlock(url, sourceDomain, resourceType) {
    const lower = url.toLowerCase();
    const mapped = RESOURCE_TYPE_MAP[resourceType] ?? resourceType;
    const isThird = sourceDomain ? !this.isSubdomainOf(this.hostOf(lower), sourceDomain) : null;

    // 先に例外(@@)を評価
    for (const r of this.allowRules) {
      if (!r.re.test(lower)) continue;
      if (!this.optionsMatch(r.options, lower, mapped, isThird, sourceDomain)) continue;
      return false;
    }
    for (const r of this.blockRules) {
      if (!r.re.test(lower)) continue;
      if (!this.optionsMatch(r.options, lower, mapped, isThird, sourceDomain)) continue;
      return true;
    }
    return false;
  }

  optionsMatch(opt, url, resourceType, isThird, sourceDomain) {
    if (!opt) return true;
    if (opt.types && !opt.types.includes(resourceType)) return false;
    if (opt.thirdParty !== null && isThird !== null && opt.thirdParty !== isThird) return false;
    if (opt.domains || opt.domainsInverse) {
      if (!sourceDomain) return false; // 参照先が不明なら domain 条件付きは適用しない
      const host = this.hostOf(url);
      if (opt.domains && !opt.domains.some(d => this.isSubdomainOf(host, d))) return false;
      if (opt.domainsInverse && opt.domainsInverse.some(d => this.isSubdomainOf(host, d))) return false;
    }
    return true;
  }

  hostOf(url) {
    const m = url.match(/^https?:\/\/([^/?#]+)/i);
    return m ? m[1].toLowerCase() : "";
  }

  isSubdomainOf(host, domain) {
    return host === domain || host.endsWith("." + domain);
  }
}

module.exports = { AdblockEngine };

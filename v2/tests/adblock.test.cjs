// tests/adblock.test.cjs — EasyList フィルタエンジン(adblock.cjs)の単体テスト
// 実行: node --test tests/
//
// 注意: テスト名に [既知バグ] とあるものは現状の欠陥を固定化する性格のテスト。
// P1-3/P2-1 および P3-1/P3-2 の指摘は 2026-10-28 の修正で解消済み(該当テストは
// 回帰テストとして期待値を反転済み)。詳細は REVIEW-2026-10-28.md。

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { AdblockEngine } = require("../electron/adblock.cjs");

function engine(text) {
  const e = new AdblockEngine();
  e.loadFromText(text);
  return e;
}

// ── [P1-3] || ドメインアンカー(修正済み・回帰テスト)────
// ruleToRegExp はアンカー前置きをエスケープループの外で連結する。
// ループ内で変換すると ^ が区切りクラスに化け、|| 系ルール(EasyList の約67%)が
// すべて死んでいた。

test("[P1-3 修正] || ドメインアンカーの EasyList 系ルールが一致する", () => {
  // EasyList 実在形式のサンプル(||ドメイン^)
  const e = engine("||doubleclick.net^\n||ads.example.com^\n");
  assert.equal(e.shouldBlock("https://ad.doubleclick.net/ddm/adj/", null, "script"), true);
  assert.equal(e.shouldBlock("https://ads.example.com/x.js", null, "script"), true);
  // サブドメインにも一致(ホスト名の途中で始まらない= . を前に許す)
  assert.equal(e.shouldBlock("https://sub.ads.example.com/x.js", null, "script"), true);
});

test("[P1-3 修正] || の一致はドメイン境界からのみ(部分一致しない)", () => {
  const e = engine("||badexample.com^\n");
  // notbadexample.com は badexample.com を含むがドメイン途中からの一致は不可
  assert.equal(e.shouldBlock("https://notbadexample.com/x.js", null, "script"), false);
  assert.equal(e.shouldBlock("https://badexample.com/x.js", null, "script"), true);
});

test("[P1-3 修正] @@|| 例外ルールが機能し、例外はブロックに勝つ", () => {
  const e = engine("||ads.example.com^\n@@||ads.example.com/allow^\n");
  assert.equal(e.shouldBlock("https://ads.example.com/allow/x.js", null, "script"), false); // 例外適用
  assert.equal(e.shouldBlock("https://ads.example.com/x.js", null, "script"), true); // 例外外はブロック
});

test("[P1-3 修正] | 先頭アンカー(prefix)が一致する", () => {
  const e = engine("|https://tracker.example.com/x\n");
  assert.equal(e.shouldBlock("https://tracker.example.com/x", null, "script"), true);
  // URL 先頭でのみ一致(途中に同じ文字列が現れても不一致)
  assert.equal(e.shouldBlock("https://evil.com/?u=https://tracker.example.com/x", null, "script"), false);
});

test("生成される正規表現の確認: アンカー部分は記号ごとエスケープされない", () => {
  const e = new AdblockEngine();
  const re = e.blockRules; // (まだ空)
  assert.equal(re.length, 0);
  const e2 = engine("||ads.example.com^\n");
  // "^[a-z]+://…" のアンカーがそのまま生きる(旧実装は \[a-z\]\+:\/\/ に文字列化していた)
  const src = e2.blockRules[0].re.source;
  assert.ok(src.startsWith("^[a-z]+"), `アンカーが先頭に来る: ${src}`);
  assert.doesNotMatch(src, /\\\[/, "アンカーの [ がエスケープされていない");
  assert.doesNotMatch(src, /\\\+/);
});

// ── 非アンカールール(現状でも機能する経路)────

test("非アンカーの部分文字列ルールは機能する", () => {
  const e = engine("/badpath/\n");
  assert.equal(e.shouldBlock("https://h.com/badpath/x.js", null, "script"), true);
  assert.equal(e.shouldBlock("https://h.com/good/x.js", null, "script"), false);
});

test("ワイルドカード(*)とセパレータ(^)を含む非アンカーパターン", () => {
  const e = engine("/cdn/*/ads/\nbad^path\n");
  assert.equal(e.shouldBlock("https://h.com/cdn/x/ads/a.js", null, "script"), true);
  assert.equal(e.shouldBlock("https://h.com/cdn/x/v/a.js", null, "script"), false);
  assert.equal(e.shouldBlock("https://h.com/bad/path", null, "script"), true); // ^ = 区切り文字
});

test("[P3-1 修正] 末尾 ^ は区切り文字またはURL末尾(EndOfString)に一致する", () => {
  // adblock 仕様では ^ は「区切り文字またはURL末尾」。旧実装は1文字区切りのみで
  // 末尾で終わる URL に一致しなかった
  const e = engine("doubleclick.net^\n");
  assert.equal(e.shouldBlock("https://r.com/?u=https://doubleclick.net", null, "script"), true); // 末尾一致
  assert.equal(e.shouldBlock("https://r.com/x/doubleclick.net/", null, "script"), true); // 区切りがあれば一致
  // 区切りでも末尾でもなければ一致しない(例: 後続がアルファベト)
  assert.equal(e.shouldBlock("https://r.com/doubleclick.netevil.com/", null, "script"), false);
});

test("コメント行・要素非表示ルールは読み飛ばす", () => {
  const e = engine("! Title: x\n[AdbList]\n###ad-banner\n/badpath/\n");
  assert.equal(e.ruleCount, 1);
});

test("$script オプション: script 以外の種別には適用しない", () => {
  const e = engine("/badscript/$script\n");
  assert.equal(e.shouldBlock("https://h.com/badscript/x.js", null, "script"), true);
  assert.equal(e.shouldBlock("https://h.com/badscript/x.png", null, "image"), false);
});

test("$third-party: 参照元と同一ドメインなら適用しない", () => {
  const e = engine("/tads/$third-party\n");
  // sourceDomain = h.com → URLホスト h.com は同一 = first-party
  assert.equal(e.shouldBlock("https://h.com/tads/x.js", "h.com", "script"), false);
  // 参照元が別ドメイン = third-party
  assert.equal(e.shouldBlock("https://cdn.other.org/tads/x.js", "h.com", "script"), true);
});

test("[P3-2 修正] $third-party/$~third-party は参照元不明(リファレラ無し)では適用しない", () => {
  // sourceDomain=null → isThird=null で第三者判定を検証できない。旧実装は検証を
  // 素通りして適用していた(軽微な過剰適用/過剰除外)。domain= と同じ「検証不能は
  // 適用しない」方針に揃えた
  const e = engine("/tads/$third-party\n/good/$~third-party\n");
  assert.equal(e.shouldBlock("https://cdn.other.org/tads/x.js", null, "script"), false); // 検証不能→適用しない
  assert.equal(e.shouldBlock("https://h.com/good/x.js", null, "script"), false); // ~third-party も同様
  // 対照: 参照元が分かれば従来どおり機能する
  assert.equal(e.shouldBlock("https://cdn.other.org/tads/x.js", "h.com", "script"), true);
  assert.equal(e.shouldBlock("https://h.com/tads/x.js", "h.com", "script"), false);
});

// ── 例外ルール評価のゲート(hasMatch)──────────

test("例外ルール(@@): 短いリテラルの例外が共存する場合は正しく機能する", () => {
  // allowAny に入る例外(区切り込みの最長リテラルが6文字未満)が1つでもあれば
  // hasMatch が常に true になり、例外評価が走る
  const e = engine("/bad/\n@@x.co\n");
  assert.equal(e.shouldBlock("https://x.co/bad/q.js", null, "script"), false);
  assert.equal(e.shouldBlock("https://h.com/bad/q.js", null, "script"), true);
});

test("[P2-1 修正] 例外がすべて6文字以上のリテラルでも例外評価が走る", () => {
  // 旧実装は hasMatch() がインデックス鍵(6文字)を4文字スライスで引くため常に false を
  // 返し、allowAny が空のリスト構成では例外ルールの評価自体が行われなかった(過剰ブロック)。
  const e = engine("/badpath/\n@@/badpath/allowedlong/\n");
  assert.equal(e.shouldBlock("https://h.com/badpath/allowedlong/a.js", null, "script"), false); // 例外適用
  assert.equal(e.shouldBlock("https://h.com/badpath/x.js", null, "script"), true); // 例外外はブロック
});

// ── インデックス internals ────────────────────

test("literalKey: 6文字以上のリテラルを持つルールはインデックス化される", () => {
  const e = new AdblockEngine();
  // 区切り文字(/ 等)はリテラルの一部として残る(ワイルドカードは * と ^ と | のみ)
  assert.deepEqual(e.literalKey("/ads.example.com/"), { key: "/ads.e", run: "/ads.example.com/" });
  // 最長のリテラル列を採用(ワイルドカードで分断される)
  assert.deepEqual(e.literalKey("/a.*/longliteral/"), { key: "/longl", run: "/longliteral/" });
  assert.equal(e.literalKey("/x/a/"), null); // 6文字未満 → 常時全走査(allowAny/blockAny)
});

test("candidates: インデックス化されたルールはURL中の鍵で拾える", () => {
  const e = engine("/tracker.example.net/\n");
  // run は "/tracker.example.net/"(区切り込み)のため、その形でURLに現れる必要がある
  assert.equal(e.shouldBlock("https://h.com/tracker.example.net/a.js", null, "script"), true);
});

test("loadFromText: ルール数上限とバージョン取得", () => {
  const e = new AdblockEngine();
  const lines = ["! Version: 202610281200"];
  for (let i = 0; i < 100; i++) lines.push(`/host${i}.example.com/`);
  e.loadFromText(lines.join("\n"));
  assert.equal(e.ruleCount, 100);
  assert.equal(e.listVersion, "202610281200");
});

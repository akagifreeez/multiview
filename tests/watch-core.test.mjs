// tests/watch-core.test.mjs — 監視コア(parseWatchTarget / WatchManager)の単体テスト
// 実行: node --test tests/
// ネットワークアクセスは行わない(check() は空リストでの呼び出しのみ)。

"use strict";

import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { WatchManager, parseWatchTarget, ytRecentVideos, sourceKeyOf, isSourceOpenInView } from "../scripts/watch-core.mjs";

// ── parseWatchTarget ─────────────────────────

test("YouTube チャンネル URL(/channel/UC…)", () => {
  assert.deepEqual(
    parseWatchTarget("https://www.youtube.com/channel/UCYSM0hcTDEyoOFoQifRoFSw"),
    { kind: "youtube", channelId: "UCYSM0hcTDEyoOFoQifRoFSw", label: "UCYSM0hcTDEyoOFoQifRoFSw" },
  );
});

test("YouTube @handle URL(ASCII)", () => {
  assert.deepEqual(
    parseWatchTarget("https://youtube.com/@ShirosakiRagu"),
    { kind: "youtube", handle: "ShirosakiRagu", label: "@ShirosakiRagu" },
  );
});

test("YouTube @handle(日本語・生文字列入力)", () => {
  assert.deepEqual(
    parseWatchTarget("@可否モカ"),
    { kind: "youtube", handle: "可否モカ", label: "@可否モカ" },
  );
});

test("YouTube @handle(日本語・パーセントエンコードされたURL入力)", () => {
  assert.deepEqual(
    parseWatchTarget("https://www.youtube.com/@%E5%8F%AF%E5%90%A6%E3%83%A2%E3%82%AB"),
    { kind: "youtube", handle: "可否モカ", label: "@可否モカ" },
  );
});

test("Twitch チャンネル URL・裸チャンネル名は小文字化", () => {
  assert.deepEqual(
    parseWatchTarget("https://www.twitch.tv/Kenki521"),
    { kind: "twitch", channel: "kenki521", label: "kenki521" },
  );
  assert.deepEqual(
    parseWatchTarget("Kenki521"),
    { kind: "twitch", channel: "kenki521", label: "kenki521" },
  );
});

test("非対応入力は null", () => {
  assert.equal(parseWatchTarget(""), null);
  assert.equal(parseWatchTarget(null), null);
  assert.equal(parseWatchTarget("https://vimeo.com/x"), null);
  assert.equal(parseWatchTarget("twitch.tv/ab"), null); // 3文字未満
  assert.equal(parseWatchTarget("twitch.tv/-bad-name-"), null);
});

// ── WatchManager(ファイル永続化・重複判定)────────

async function tempManager() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mv-watch-"));
  const file = path.join(dir, "watch.json");
  return { wm: new WatchManager(file, crypto), dir, file };
}

test("load: ファイルが無いときは空リスト", async () => {
  const { wm } = await tempManager();
  assert.deepEqual(await wm.load(), []);
});

test("add → save → load で復元できる", async () => {
  const { wm, file } = await tempManager();
  const r = await wm.add("https://youtube.com/@ShirosakiRagu");
  assert.equal(r.added !== undefined, true);
  assert.equal(wm.list.length, 1);
  const raw = JSON.parse(await fs.readFile(file, "utf8"));
  assert.equal(raw.length, 1);
  assert.equal(raw[0].handle, "ShirosakiRagu");
  const wm2 = new WatchManager(file, crypto);
  assert.equal((await wm2.load()).length, 1);
});

test("add: 同一 handle の重複追加は弾く", async () => {
  const { wm } = await tempManager();
  await wm.add("https://youtube.com/@ShirosakiRagu");
  const r = await wm.add("youtube.com/@ShirosakiRagu");
  assert.equal(r.duplicate !== undefined, true);
  assert.equal(wm.list.length, 1);
});

test("add: Twitch は大文字小文字違いも重複と判定", async () => {
  const { wm } = await tempManager();
  await wm.add("https://www.twitch.tv/kenki521");
  const r = await wm.add("https://www.twitch.tv/KENKI521");
  assert.equal(r.duplicate !== undefined, true);
  assert.equal(wm.list.length, 1);
});

test("add: 未解決の handle 登録と UC.. 直登録は重複判定できない(既知の設計上の隙間)", () => {
  // handle は channelId 解決後に一致するが、解決前の handle-only エントリと
  // /channel/UC… で追加した同一チャンネルは別扱いになる。リストが重複しうる
  // 現状挙動の固定化(改善提案は REVIEW-2026-10-28.md P3)。
  // (ネットワーク不要の範囲では in-memory でのみ確認)
  const wm = new WatchManager("unused.json", crypto);
  wm.list.push({ id: "a", kind: "youtube", handle: "x", label: "@x" });
  const target = parseWatchTarget("https://www.youtube.com/channel/UCYSM0hcTDEyoOFoQifRoFSw");
  const dup = wm.list.find(w =>
    (target.kind === "youtube" && w.kind === "youtube"
      && (w.channelId && w.channelId === target.channelId || w.handle && w.handle === target.handle)));
  assert.equal(dup, undefined); // 解決前は重複と判定されない
});

test("add: 対応外 URL はエラーを返しリストを汚さない", async () => {
  const { wm } = await tempManager();
  const r = await wm.add("https://example.com/");
  assert.equal(typeof r.error, "string");
  assert.equal(wm.list.length, 0);
});

test("remove: 存在するIDは削除・存在しないIDは null", async () => {
  const { wm } = await tempManager();
  const r = await wm.add("https://www.twitch.tv/kenki521");
  assert.equal((await wm.remove("no-such-id")), null);
  const list = await wm.remove(r.added);
  assert.deepEqual(list, []);
});

test("check: 空リストなら空 items をキャッシュして完了(ネットワーク不要)", async () => {
  const { wm } = await tempManager();
  const cache = await wm.check();
  assert.deepEqual(cache.items, []);
  assert.equal(typeof cache.checkedAt, "number");
  // 60秒以内の再呼び出しはキャッシュを返す(checkedAt 不変)
  const again = await wm.check();
  assert.equal(again.checkedAt, cache.checkedAt);
});

// ── 配信開始通知の「既に開いているか」判定(P3-6)──
// Electron main の monitorOnce は、対象配信が既にどれかの窓のビューで開いていれば
// OS 通知を出さない(窓内の表示で足りる)。その判定に使う純粋関数

test("[P3-6] sourceKeyOf: YouTube は動画ID、Twitch はチャンネル/VOD で比較キー", () => {
  assert.equal(sourceKeyOf({ kind: "youtube", videoId: "jNQXAC9IVRw" }), "y:jNQXAC9IVRw");
  assert.equal(sourceKeyOf({ kind: "twitch", channel: "shirone" }), "t:shirone");
  assert.equal(sourceKeyOf({ kind: "twitch", video: "123456789" }), "t:123456789");
});

test("[P3-6] isSourceOpenInView: 対象配信がどれかの窓で開いていれば true", () => {
  // managers は各窓の manager(viewManagers の値)の形: { views: Map<slotId, {mvKey}> }
  const managers = [
    { views: new Map([["a", { mvKey: "y:jNQXAC9IVRw" }]]) },
    { views: new Map([["b", { mvKey: "t:shirone" }], ["c", { mvKey: "y:dQw4w9WgXcQ" }]]) },
  ];
  assert.equal(isSourceOpenInView({ kind: "youtube", videoId: "jNQXAC9IVRw" }, managers), true, "1窓目の YouTube");
  assert.equal(isSourceOpenInView({ kind: "twitch", channel: "shirone" }, managers), true, "2窓目の Twitch");
  assert.equal(isSourceOpenInView({ kind: "twitch", channel: "other_channel" }, managers), false, "開いていないチャンネル");
  assert.equal(isSourceOpenInView({ kind: "youtube", videoId: "abcDEF123_4" }, managers), false, "開いていない動画");
  assert.equal(isSourceOpenInView({ kind: "twitch", channel: "shirone" }, []), false, "窓が無ければ false");
});

// ── ytRecentVideos の失敗キャッシュ(P3-9)───
// ネットワークは globalThis.fetch のスタブで差し替える(実ネットワーク不使用)

test("[P3-9 修正] ytRecentVideos は取得失敗をキャッシュしない(空配列の5分固着を防ぐ)", async () => {
  const realFetch = globalThis.fetch;
  const realSetTimeout = globalThis.setTimeout;
  const calls = [];
  // RSS 再試行のバックオフ(1.5s/3s)と fetch の中止タイマーを即時解決にして速くする
  globalThis.setTimeout = (fn) => { if (typeof fn === "function") fn(); return 0; };
  // /videos ページの最小構成(サムネ+長さバッジ+タイトルで1動画分)
  const page = '"url":"https://i.ytimg.com/vi/abcdefghijk/hq.jpg","text":"12:34","content":"アーカイブテスト動画タイトル"';
  const ch = "UCtest_p3nine_0000000X";
  try {
    // 1回目: 全経路が失敗(旧実装はこの空配列を5分キャッシュした)
    globalThis.fetch = async () => { throw new Error("network down"); };
    const first = await ytRecentVideos(ch);
    assert.equal(first.length, 0);
    // 2回目: 復旧。失敗がキャッシュされていたら再取得されず空のままになる
    globalThis.fetch = async (url) => { calls.push(String(url)); return { ok: true, body: {}, text: async () => page }; };
    const second = await ytRecentVideos(ch);
    assert.equal(calls.length, 1, "失敗後に再取得が走った");
    assert.equal(second.length, 1);
    assert.equal(second[0].videoId, "abcdefghijk");
  } finally {
    globalThis.fetch = realFetch;
    globalThis.setTimeout = realSetTimeout;
  }
});

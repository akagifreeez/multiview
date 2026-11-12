// parse-source と clampRect のテスト(v1 で見つかったバグの回帰含む)
import test from "node:test";
import assert from "node:assert/strict";
import { parseSource } from "../shared/parse-source.mjs";
import { clampRect, normalizeSlot } from "../electron/store.mjs";

test("parseSource: 標準的な YouTube URL", () => {
  assert.deepEqual(parseSource("https://www.youtube.com/watch?v=dQw4w9WgXcQ"), { kind: "youtube", videoId: "dQw4w9WgXcQ" });
  assert.deepEqual(parseSource("https://youtu.be/dQw4w9WgXcQ"), { kind: "youtube", videoId: "dQw4w9WgXcQ" });
  assert.deepEqual(parseSource("https://www.youtube.com/live/dQw4w9WgXcQ?feature=share"), { kind: "youtube", videoId: "dQw4w9WgXcQ" });
  assert.deepEqual(parseSource("dQw4w9WgXcQ"), { kind: "youtube", videoId: "dQw4w9WgXcQ" });
});

test("parseSource: v= はパラメータ名の一部と誤認しない(P1修正の回帰)", () => {
  // nov=1 のようなパラメータ名を v= と誤認して後続の値を掴んだ旧実装の回帰
  assert.deepEqual(
    parseSource("https://www.youtube.com/watch?nov=1&v=abcdefghijk"),
    { kind: "youtube", videoId: "abcdefghijk" }
  );
  assert.deepEqual(
    parseSource("https://www.youtube.com/watch?list=xyz&v=abcdefghijk&t=10"),
    { kind: "youtube", videoId: "abcdefghijk" }
  );
});

test("parseSource: Twitch のチャンネルと VOD", () => {
  assert.deepEqual(parseSource("https://www.twitch.tv/shirone"), { kind: "twitch", channel: "shirone" });
  assert.deepEqual(parseSource("https://www.twitch.tv/videos/123456789"), { kind: "twitch", video: "123456789", channel: null });
  // /videos/<ID桁数外> はチャンネル名 "videos" として誤開きしていた旧実装の回帰
  assert.equal(parseSource("https://www.twitch.tv/videos/abc"), null);
});

test("parseSource: 対応外は null", () => {
  assert.equal(parseSource(""), null);
  assert.equal(parseSource("https://example.com/video"), null);
  assert.equal(parseSource("https://www.youtube.com/channel/UCxxxx"), null);
});

test("clampRect: 作業領域内ならそのまま", () => {
  const wa = [{ x: 0, y: 0, width: 1920, height: 1040 }];
  const rect = { x: 100, y: 100, width: 960, height: 540 };
  assert.deepEqual(clampRect(rect, wa), rect);
});

test("clampRect: 画面外に飛んだ矩形は第1作業領域へ戻す(v1のx=3000事故の防御)", () => {
  const wa = [{ x: 0, y: 0, width: 1920, height: 1040 }];
  const rect = { x: 3000, y: 100, width: 960, height: 540 };
  const out = clampRect(rect, wa);
  assert.equal(out.x, 32);
  assert.equal(out.width, 960);
});

test("clampRect: サブモニター(負座標)も有効な作業領域として扱う", () => {
  const was = [
    { x: 0, y: 0, width: 1920, height: 1040 },
    { x: -1920, y: 0, width: 1920, height: 1040 },
  ];
  const rect = { x: -1800, y: 100, width: 960, height: 540 };
  assert.deepEqual(clampRect(rect, was), rect);
});

test("normalizeSlot: 負やゼロの幅は棄てる(保存→復元で配置が壊れない)", () => {
  const s = normalizeSlot({ kind: "youtube", videoId: "abcdefghijk", label: "x", rect: { x: 10, y: 10, width: 0, height: 100 } });
  assert.equal(s.rect, undefined);
  const s2 = normalizeSlot({ kind: "youtube", videoId: "abcdefghijk", label: "x", rect: { x: 10, y: 10, width: -5, height: 100 } });
  assert.equal(s2.rect, undefined);
  const s3 = normalizeSlot({ kind: "youtube", videoId: "abcdefghijk", label: "x", rect: { x: 10, y: 10, width: 320, height: 180 } });
  assert.deepEqual(s3.rect, { x: 10, y: 10, width: 320, height: 180 });
});

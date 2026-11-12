// isSourceInSlots のテスト。「未定義同士の同値比較が真になる」バグの回帰。
// このバグで (a) 手動追加の二重チェックが全 Twitch チャンネルを「重複」と誤判定、
// (b) Twitch VOD 同士を「開いている」と誤判定していた。
import test from "node:test";
import assert from "node:assert/strict";
import { isSourceInSlots } from "../shared/slots.mjs";

const slots = [
  { kind: "youtube", videoId: "abcdefghijk" },
  { kind: "twitch", channel: "shirone" },
  { kind: "twitch", video: "123456789", channel: undefined },
];

test("開いているソースは true", () => {
  assert.equal(isSourceInSlots(slots, { kind: "youtube", videoId: "abcdefghijk" }), true);
  assert.equal(isSourceInSlots(slots, { kind: "twitch", channel: "shirone" }), true);
  assert.equal(isSourceInSlots(slots, { kind: "twitch", video: "123456789" }), true);
});

test("別チャンネル/別VODは false(undefined===undefined の誤判定をしない)", () => {
  assert.equal(isSourceInSlots(slots, { kind: "twitch", channel: "kenki521" }), false);
  assert.equal(isSourceInSlots(slots, { kind: "twitch", video: "987654321" }), false);
  assert.equal(isSourceInSlots(slots, { kind: "youtube", videoId: "zyxwvutsrqp" }), false);
});

test("videoId の無い壊れたソースは決して一致しない", () => {
  assert.equal(isSourceInSlots(slots, { kind: "youtube", videoId: undefined }), false);
  assert.equal(isSourceInSlots(slots, { kind: "twitch", channel: undefined }), false);
});

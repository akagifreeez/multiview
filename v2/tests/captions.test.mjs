// captions-pcm の純関数テスト
import test from "node:test";
import assert from "node:assert/strict";
import { decimateToMono, toInt16Pcm, parseWav } from "../shared/captions-pcm.mjs";

test("decimateToMono: 16kHz はそのままの長さ(mono化のみ)", () => {
  const L = [0.5, 0.25, -0.5, 0.75];
  const out = decimateToMono(L, L, 16000);
  assert.equal(out.length, 4);
  assert.deepEqual(out, [0.5, 0.25, -0.5, 0.75]);
});

test("decimateToMono: 48kHz は 3 サンプルずつ平均する簡易LPF(v1と同じ数学)", () => {
  const L = [1, 0, 0, 1, 0, 0];
  const R = [0, 0, 0, 0, 0, 0];
  const out = decimateToMono(L, R, 48000);
  assert.equal(out.length, 2);
  // グループごとの (L+R)/2 の平均: (0.5+0+0)/3 = 1/6
  assert.ok(Math.abs(out[0] - 1 / 6) < 1e-12);
  assert.ok(Math.abs(out[1] - 1 / 6) < 1e-12);
});

test("toInt16Pcm: クランプと正負のスケーリング", () => {
  const out = toInt16Pcm([1.5, -1.5, 0, 0.5]);
  assert.deepEqual([...out], [32767, -32768, 0, 16383]);
});

test("parseWav: 最小のRIFF wav を読める", () => {
  // 16kHz mono 16bit で 2 サンプル分の wav を手で組む
  const pcm = Int16Array.from([1000, -1000]);
  const h = Buffer.alloc(44);
  h.write("RIFF", 0);
  h.writeUInt32LE(36 + pcm.length * 2, 4);
  h.write("WAVE", 8);
  h.write("fmt ", 12);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(16000, 24);
  h.writeUInt32LE(32000, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36);
  h.writeUInt32LE(pcm.length * 2, 40);
  const buf = Buffer.concat([h, Buffer.from(pcm.buffer)]);
  const parsed = parseWav(buf);
  assert.equal(parsed.sampleRate, 16000);
  assert.equal(parsed.channels, 1);
  assert.deepEqual([...parsed.samples], [1000, -1000]);
});

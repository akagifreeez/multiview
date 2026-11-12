// captions-pcm.mjs — 字幕の PCM 変換(純関数)。renderer のタップとセルフテストで
// 同じ経路を使い、テストからも検証できるように分離した。
const TARGET_SR = 16000;

// Float32 の L/R を targetSr 相当に間引き平均して mono 化する(v1 タップと同じ数学)
export function decimateToMono(L, R = L, sourceSr = TARGET_SR) {
  const dec = Math.max(1, Math.round(sourceSr / TARGET_SR));
  const out = [];
  for (let i = 0; i < L.length; i += dec) {
    let sum = 0, n = 0;
    for (let j = 0; j < dec && i + j < L.length; j++) {
      sum += ((L[i + j] ?? 0) + (R[i + j] ?? 0)) / 2;
      n++;
    }
    out.push(n ? sum / n : 0);
  }
  return out;
}

// Float32(-1..1) を 16bit PCM へ(v1 sendCaptionChunk と同じクランプ)
export function toInt16Pcm(floats) {
  const pcm = new Int16Array(floats.length);
  for (let i = 0; i < floats.length; i++) {
    const v = Math.max(-1, Math.min(1, floats[i] ?? 0));
    pcm[i] = v < 0 ? v * 32768 : v * 32767;
  }
  return pcm;
}

// WAV(RIFF) の data チャンクと fmt を読む(セルフテスト用の最小パーサ)。
// 戻り値: { sampleRate, channels, bits, samples: Int16Array(全チャンネルinterleaved) }
export function parseWav(buf) {
  if (buf.length < 44 || buf.toString("ascii", 0, 4) !== "RIFF") throw new Error("not a RIFF file");
  let pos = 12;
  let fmt = null;
  let data = null;
  while (pos + 8 <= buf.length) {
    const id = buf.toString("ascii", pos, pos + 4);
    const size = buf.readUInt32LE(pos + 4);
    if (id === "fmt ") {
      fmt = {
        channels: buf.readUInt16LE(pos + 10),
        sampleRate: buf.readUInt32LE(pos + 12),
        bits: buf.readUInt16LE(pos + 22),
      };
    } else if (id === "data") {
      data = buf.subarray(pos + 8, pos + 8 + size);
    }
    pos += 8 + size + (size % 2);
  }
  if (!fmt || !data) throw new Error("fmt/data chunk missing");
  const samples = new Int16Array(data.length / 2);
  for (let i = 0; i < samples.length; i++) samples[i] = data.readInt16LE(i * 2);
  return { ...fmt, samples };
}

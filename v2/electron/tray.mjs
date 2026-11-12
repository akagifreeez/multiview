// tray.mjs — トレイ常駐。全窓を閉じてもアプリは生き続け、トレイから戻る/終了する。
// アイコンは 16x16 の塗り PNG をその場で生成する(v1 main.mjs windowIcon の移植)。
import { Menu, Tray, nativeImage } from "electron";
import zlib from "node:zlib";

function windowIcon() {
  const W = 16, H = 16;
  const raw = Buffer.alloc(H * (1 + W * 3));
  for (let y = 0; y < H; y++) {
    const row = y * (1 + W * 3);
    raw[row] = 0;
    for (let x = 0; x < W; x++) {
      const i = row + 1 + x * 3;
      const corner = (x < 2 && y < 2) || (x >= W - 2 && y < 2) || (x < 2 && y >= H - 2) || (x >= W - 2 && y >= H - 2);
      if (corner) { raw[i] = raw[i + 1] = raw[i + 2] = 0; }
      else { raw[i] = 0x0a; raw[i + 1] = 0x84; raw[i + 2] = 0xff; }
    }
  }
  const crcTable = [];
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0);
  ihdr.writeUInt32BE(H, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return nativeImage.createFromBuffer(Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]));
}

export function createTray({ showControl, quit }) {
  const tray = new Tray(windowIcon());
  tray.setToolTip("Multiview");
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: "コントロール窓を表示", click: () => showControl() },
    { type: "separator" },
    { label: "終了", click: () => quit() },
  ]));
  tray.on("click", () => showControl());
  return {
    tray,
    setBlocked(n) {
      try {
        tray.setToolTip(`Multiview — 広告 ${n} ブロック`);
      } catch { }
    },
  };
}

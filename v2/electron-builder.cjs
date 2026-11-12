// electron-builder.cjs — Multiview v2 の Windows パッケージング設定。
// v1 と並走するため name は multiview2(v1 のインストールを壊さない)。
// 移行時に正式名へ変えるかどうかは本人判断。
"use strict";

module.exports = {
  appId: "net.akagifreeez.multiview2",
  productName: "Multiview2",
  directories: {
    output: "dist",
    buildResources: "build",
  },
  files: [
    "electron/**",
    "control/**",
    "player/**",
    "shared/**",
    "server.mjs",
    "!**/*.map",
  ],
  win: {
    target: [
      { target: "nsis", arch: ["x64"] },
      { target: "portable", arch: ["x64"] },
    ],
  },
  nsis: {
    oneClick: true,
    perMachine: false,
    deleteAppDataOnUninstall: false,
  },
};

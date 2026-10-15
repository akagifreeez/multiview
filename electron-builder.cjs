// electron-builder.js — Multiview の Windows パッケージング設定
"use strict";

module.exports = {
  appId: "net.akagifreeez.multiview",
  productName: "Multiview",
  directories: {
    output: "dist",
    buildResources: "build",
  },
  files: [
    "index.html",
    "player.html",
    "app.js",
    "watch.js",
    "style.css",
    "electron/**",
    "scripts/**",
    "data/watch.json",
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
    // 常駐アプリのため、インストール後に自動起動する
    runAfterFinish: true,
    deleteAppDataOnUninstall: false,
  },
  portable: {
    // ポータブル版は設定を exe と同じ場所に置かない(AppData を使う)ため設定なし
  },
};

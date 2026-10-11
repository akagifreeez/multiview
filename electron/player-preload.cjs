// electron/player-preload.cjs — ビュー用プレイヤーページ(player.html)にコマンド受信を提供する
"use strict";

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("playerBridge", {
  onCommand: (cb) => ipcRenderer.on("player-command", (_e, detail) => cb(detail)),
});

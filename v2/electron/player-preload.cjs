// electron/player-preload.cjs — player 窓に playerBridge を公開する。
// main → player 窓への一方向通信(コマンド/チャット切替/字幕)だけを渡す。
"use strict";

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("playerBridge", {
  onCommand: (cb) => ipcRenderer.on("mv:player-command", (_e, func, args) => cb({ func, args })),
  onChat: (cb) => ipcRenderer.on("mv:player-chat", (_e, on) => cb(on)),
  onCaption: (cb) => ipcRenderer.on("mv:player-caption", (_e, d) => cb(d)),
});

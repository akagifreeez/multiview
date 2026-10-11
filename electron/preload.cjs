// electron/preload.cjs — renderer に multiview API を公開する(Web 版の /api/* の代替)
"use strict";

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("multiview", {
  desktop: true,
  watchList: () => ipcRenderer.invoke("mv:watch:list"),
  watchAdd: (url) => ipcRenderer.invoke("mv:watch:add", url),
  watchRemove: (id) => ipcRenderer.invoke("mv:watch:remove", id),
  liveCheck: () => ipcRenderer.invoke("mv:live-check"),
  newWindow: () => ipcRenderer.invoke("mv:new-window"),
  // メインプロセスからの配信開始(通知クリック)を受け取る
  onOpenLive: (cb) => ipcRenderer.on("mv:open-live", (_e, detail) => cb(detail)),
});

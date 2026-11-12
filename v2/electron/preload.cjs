// electron/preload.cjs — コントロール窓に multiview API を公開する。
// 状態は localStorage でなく main の store(状態の単一の真実)から受ける。
"use strict";

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("mv", {
  desktop: true,
  getState: () => ipcRenderer.invoke("mv:get-state"),
  addFromText: (text) => ipcRenderer.invoke("mv:slots:add-from-text", text),
  closeSlot: (id) => ipcRenderer.invoke("mv:slots:close", id),
  toggleChat: (id, on) => ipcRenderer.invoke("mv:slots:toggle-chat", id, on),
  focusSlot: (id) => ipcRenderer.invoke("mv:slots:focus", id),
  toggleAlwaysOnTop: (id) => ipcRenderer.invoke("mv:slots:always-on-top", id),
  reloadSlot: (id) => ipcRenderer.invoke("mv:slots:reload", id),
  setVolume: (id, v) => ipcRenderer.invoke("mv:slots:set-volume", id, v),
  setListen: (id, on) => ipcRenderer.invoke("mv:slots:set-listen", id, on),
  setPref: (key, value) => ipcRenderer.invoke("mv:prefs:set", key, value),
  openLogin: (site) => ipcRenderer.invoke("mv:open-login", site),
  playerCommand: (id, func, args) => ipcRenderer.invoke("mv:player-command", id, func, args),
  captureIds: () => ipcRenderer.invoke("mv:capture-ids"),
  // 字幕(ローカル whisper)
  captionChunk: (slotId, pcmBuffer) => ipcRenderer.invoke("mv:caption:chunk", slotId, pcmBuffer),
  captionPrewarm: () => ipcRenderer.invoke("mv:caption:prewarm"),
  captionStatus: () => ipcRenderer.invoke("mv:caption:status"),
  captionActive: (on) => ipcRenderer.send("mv:caption:active", on),
  // main からの通知メッセージ(ダウンロード進捗など)
  onToast: (cb) => ipcRenderer.on("mv:toast", (_e, message) => cb(message)),
  onChanged: (cb) => ipcRenderer.on("mv:store-changed", (_e, data) => cb(data)),
});

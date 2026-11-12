// electron/preload.cjs — コントロール窓に multiview API を公開する。
// 状態は localStorage でなく main の store(状態の単一の真実)から受ける。
"use strict";

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("mv", {
  desktop: true,
  getState: () => ipcRenderer.invoke("mv:get-state"),
  addFromText: (text) => ipcRenderer.invoke("mv:slots:add-from-text", text),
  closeSlot: (id) => ipcRenderer.invoke("mv:slots:close", id), // 窓だけ閉じる(カードは残る)
  openSlot: (id) => ipcRenderer.invoke("mv:slots:open-slot", id),
  deleteSlot: (id) => ipcRenderer.invoke("mv:slots:delete", id), // カードごと削除
  toggleChat: (id, on) => ipcRenderer.invoke("mv:slots:toggle-chat", id, on),
  focusSlot: (id) => ipcRenderer.invoke("mv:slots:focus", id),
  toggleAlwaysOnTop: (id) => ipcRenderer.invoke("mv:slots:always-on-top", id),
  reloadSlot: (id) => ipcRenderer.invoke("mv:slots:reload", id),
  setVolume: (id, v) => ipcRenderer.invoke("mv:slots:set-volume", id, v),
  setListen: (id, on) => ipcRenderer.invoke("mv:slots:set-listen", id, on),
  setPref: (key, value) => ipcRenderer.invoke("mv:prefs:set", key, value),
  openLogin: (site) => ipcRenderer.invoke("mv:open-login", site),
  loginState: () => ipcRenderer.invoke("mv:login-state"),
  playerCommand: (id, func, args) => ipcRenderer.invoke("mv:player-command", id, func, args),
  captureIds: () => ipcRenderer.invoke("mv:capture-ids"),
  // 監視
  watchList: () => ipcRenderer.invoke("mv:watch:list"),
  watchAdd: (url) => ipcRenderer.invoke("mv:watch:add", url),
  watchRemove: (id) => ipcRenderer.invoke("mv:watch:remove", id),
  liveCheck: () => ipcRenderer.invoke("mv:live-check"),
  // アーカイブ・同期
  archiveList: (ch) => ipcRenderer.invoke("mv:archive:list", ch),
  openSource: (payload) => ipcRenderer.invoke("mv:sources:open", payload),
  videoStartTs: (videoId) => ipcRenderer.invoke("mv:video-start-ts", videoId),
  playerState: (id) => ipcRenderer.invoke("mv:player-state", id),
  // 字幕(ローカル whisper)
  captionChunk: (slotId, pcmBuffer) => ipcRenderer.invoke("mv:caption:chunk", slotId, pcmBuffer),
  captionPrewarm: () => ipcRenderer.invoke("mv:caption:prewarm"),
  captionStatus: () => ipcRenderer.invoke("mv:caption:status"),
  captionActive: (on) => ipcRenderer.send("mv:caption:active", on),
  // main からの通知メッセージ(ダウンロード進捗など)
  onToast: (cb) => ipcRenderer.on("mv:toast", (_e, message) => cb(message)),
  onChanged: (cb) => ipcRenderer.on("mv:store-changed", (_e, data) => cb(data)),
});

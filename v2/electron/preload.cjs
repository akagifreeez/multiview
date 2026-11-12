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
  onChanged: (cb) => ipcRenderer.on("mv:store-changed", (_e, data) => cb(data)),
});

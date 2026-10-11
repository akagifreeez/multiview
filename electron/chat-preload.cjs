// electron/chat-preload.cjs — コメントパネル(chat.html)用の preload
"use strict";

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("chatBridge", {
  onComment: (cb) => ipcRenderer.on("chat:comment", (_e, c) => cb(c)),
  onSystem: (cb) => ipcRenderer.on("chat:system", (_e, msg) => cb(msg)),
});

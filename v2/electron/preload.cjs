// Phase 0 スパイク用の最小 preload。Phase 1 で正式な multiview API に置き換える。
"use strict";

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("spike", {
  getCaptureIds: () => ipcRenderer.invoke("spike:capture-ids"),
  done: (results) => ipcRenderer.invoke("spike:done", results),
});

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
  // スロット矩形+ソースを送ってビュー(プレイヤー)を同期する
  setSlots: (list) => ipcRenderer.invoke("mv:set-slots", list),
  // 同期版(ドラッグ中の追従を same フレームに乗せる用。高頻度呼び出しはドラッグ中だけ)
  setSlotsSync: (payload) => ipcRenderer.sendSync("mv:set-slots-sync", payload),
  // 指定スロットのビューを前面へ(自由配置で重なった窓の視認用)
  raiseView: (slotId) => ipcRenderer.invoke("mv:raise-view", slotId),
  // 動画クリック等で main 側が窓を前面化したことを受ける(HTML 側の重なりも揃える)
  onViewRaised: (cb) => ipcRenderer.on("mv:view-raised", (_e, slotId) => cb(slotId)),
  // exclusive listen(指定スロットだけ音を出す)
  setListen: (slotId) => ipcRenderer.invoke("mv:set-listen", slotId),
  // プレイヤー内コマンド(postMessage 中継。音量など)
  playerCommand: (slotId, func, args) => ipcRenderer.invoke("mv:player-command", slotId, func, args),
  captureIds: () => ipcRenderer.invoke("mv:capture-ids"),
  reloadSlot: (slotId) => ipcRenderer.invoke("mv:reload-slot", slotId),
  // ビューが作られたことを renderer に知らせる(音声キャプチャの即確立用)
  onViewChanged: (cb) => ipcRenderer.on("mv:views-changed", () => cb()),
  // ログイン窓(YouTube/Twitch にブラウザとしてログインし、Cookie をアプリに保存する)
  openLogin: (service) => ipcRenderer.invoke("mv:open-login", service),
  // 指定プロファイルのウィンドウを再読み込み(窓の移動先の反映用)
  reloadProfile: (profile) => ipcRenderer.invoke("mv:reload-profile", profile),
  // 開いているウィンドウのプロファイル一覧(⇥移動の候補絞り込み用)
  openProfiles: () => ipcRenderer.invoke("mv:open-profiles"),
  // コメントパネル(💬で開閉・Twitch=IRC、YouTube=live_chat ポップアップ)
  chatSubscribe: (slotId, payload) => ipcRenderer.invoke("mv:chat:subscribe", slotId, payload),
  chatUnsubscribe: (slotId) => ipcRenderer.invoke("mv:chat:unsubscribe", slotId),
  chatSetBounds: (slotId, rect) => ipcRenderer.invoke("mv:chat:set-bounds", slotId, rect),
  chatRemoveSlot: (slotId) => ipcRenderer.invoke("mv:chat:remove-slot", slotId),
  // アーカイブ閲覧・時間同期
  archiveList: (channelId) => ipcRenderer.invoke("mv:archive-list", channelId),
  videoStartTs: (videoId) => ipcRenderer.invoke("mv:video-start-ts", videoId),
  playerState: (slotId) => ipcRenderer.invoke("mv:player-state", slotId),
  // メインプロセスからの配信開始(通知クリック)を受け取る
  onOpenLive: (cb) => ipcRenderer.on("mv:open-live", (_e, detail) => cb(detail)),
  // 字幕(ローカル whisper): 音声チャンクを送り、結果をイベントで受け取る
  captionChunk: (slotId, pcmBuffer) => ipcRenderer.invoke("mv:caption:chunk", slotId, pcmBuffer),
  captionEngine: () => ipcRenderer.invoke("mv:caption:engine"),
  captionPrewarm: () => ipcRenderer.invoke("mv:caption:prewarm"),
  captionRepair: () => ipcRenderer.invoke("mv:caption:repair"),
  captionActive: (on) => ipcRenderer.send("mv:caption:active", on),
  onCaptionText: (cb) => ipcRenderer.on("mv:caption:text", (_e, d) => cb(d)),
  // main からの通知メッセージ(ダウンロード進捗など)
  onToast: (cb) => ipcRenderer.on("mv:toast", (_e, message) => cb(message)),
});

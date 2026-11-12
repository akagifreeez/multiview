// audio.mjs — player 窓の音声をコントロール窓 renderer に貸すための capture ID。
// ID は要求元 renderer 限定・10秒有効なので、renderer は要求直後に getUserMedia する
// (v1 main.mjs mv:capture-ids と同じ運用。Phase 0 スパイクで窓をまたぐ実走済み)。
// wm は登録時にまだ無い(whenReady で生成)ため getter で受ける。
export function registerAudioIpc(ipcMain, getWm) {
  ipcMain.handle("mv:capture-ids", (event) => getWm().captureIds(event.sender));
}

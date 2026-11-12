// captions.mjs — ローカル字幕(whisper.cpp CUDA サーバ)。
// whisper-server.exe + kotoba-whisper(日本語特化)を常駐させ、renderer から届いた
// 16kHz mono PCM チャンクを文字起こしして player 窓へ直接送る。
// v2 での構造変更: 推論は「1件ずつ直列」で処理し、同一スロットの未処理チャンクは
// 最新だけ残す。v1 は各窓が busy フラグで自分を抑えるだけだったため、推論スパイク
// (モデルロードやフォールバック連鎖)が起きると待ち行列が溢れて低遅延の Twitch
// がバッファ枯渇で止まった。直列+最新優先なら GPU 負荷の上限が 1 推論に張り付き、
// 字幕の遅延も 1 チャンク分以上に伸びない。
import { spawn } from "node:child_process";
import { existsSync, readdirSync, createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

const CAPTION_ZIP_URL = "https://github.com/ggml-org/whisper.cpp/releases/download/b5454/whisper-bin-win-cuda-12.4.0-x64.zip";
const CAPTION_MODEL_URL = "https://huggingface.co/kotoba-tech/kotoba-whisper-v2.0-ggml/resolve/main/ggml-kotoba-whisper-v2.0-q5_0.bin";
const MODEL_NAME = "ggml-kotoba-whisper-v2.0-q5_0.bin";

export function setupCaptions({ ipcMain, appPort, userData, root, getWm, sendToast, log }) {
  const CAPTION_PORT = 9178 + (appPort - 8813); // テスト用ポートのときは字幕サーバもずらす
  // v1(_projects/multiview)が取得済みのエンジンを流用できるなら読み取り専用で使う。
  // 無ければ userData/whisper へ取得する(repo を汚さない)
  const candidates = [
    path.join(root, "..", "tools", "whisper"),
    path.join(userData, "whisper"),
    path.join(root, "tools", "whisper"),
  ];
  const downloadDir = path.join(userData, "whisper");

  let captionSrv = null;
  let exeResolved = null;
  let modelResolved = null;
  let phase = "idle"; // idle | installing | starting | ready | error
  let phaseError = null;
  const queue = [];
  let busy = false;
  const state = { lastLatencyMs: null, lastText: "", transcribed: 0, dropped: 0 };
  let active = false; // 字幕ON(renderer が setActive で知らせる)

  function findFileDeep(name, dirs) {
    for (const d of dirs) {
      if (!d || !existsSync(d)) continue;
      const direct = path.join(d, name);
      if (existsSync(direct)) return direct;
      // 1 階層下も探す(zip がフォルダ入りで展開される場合)
      try {
        for (const e of readdirSync(d, { withFileTypes: true })) {
          if (!e.isDirectory()) continue;
          const cand = path.join(d, e.name, name);
          if (existsSync(cand)) return cand;
        }
      } catch { }
    }
    return null;
  }

  function resolveEngine() {
    exeResolved = findFileDeep("whisper-server.exe", candidates);
    modelResolved = findFileDeep(MODEL_NAME, candidates);
    return { exe: exeResolved, model: modelResolved };
  }

  function ensureCaptionServer() {
    const { exe, model } = resolveEngine();
    if (!exe || !model) return null;
    if (captionSrv) return captionSrv;
    captionSrv = spawn(exe, ["-m", model, "--host", "127.0.0.1", "--port", String(CAPTION_PORT), "--language", "ja", "-t", "4",
      // レイテンシ上限化: 雑音の多い実配信音声で温度フォールバック連鎖やビーム探索が
      // 発動すると 1 チャンクの推論が数十秒になり、直列処理の待ち行列が溢れる。
      // 速度優先で打ち切りを固定する(v1 と同じ)
      "-nf", "-bs", "1", "-bo", "1"], {
      windowsHide: true, stdio: ["ignore", "pipe", "pipe"], cwd: path.dirname(exe),
    });
    captionSrv.stderr.on("data", (d) => log?.("[whisper]", String(d).trim().slice(0, 200)));
    captionSrv.stdout.on("data", () => { });
    captionSrv.on("exit", () => { captionSrv = null; });
    captionSrv.on("error", () => { captionSrv = null; });
    return captionSrv;
  }

  async function downloadFile(url, dest, note) {
    // 応答待ちとデータ間の滞留にタイムアウトを付ける(停滞検出型・v1 と同じ)。
    // これが無いと DL がスタックしたときに呼び出し元へ戻らず字幕が永久に「準備中」になる
    const STALL_MS = 60_000;
    const ctrl = new AbortController();
    const headerTimer = setTimeout(() => ctrl.abort(new Error(`応答がタイムアウトしました (${note})`)), STALL_MS);
    let res;
    try {
      res = await fetch(url, { signal: ctrl.signal });
    } finally {
      clearTimeout(headerTimer);
    }
    if (!res.ok) throw new Error(`HTTP ${res.status} (${note})`);
    const total = Number(res.headers.get("content-length") ?? 0);
    let done = 0, last = 0;
    const out = createWriteStream(dest);
    let stall = null;
    const armStall = () => {
      clearTimeout(stall);
      stall = setTimeout(() => res.body.destroy(new Error(`ダウンロードが停滞しました (${note})`)), STALL_MS);
    };
    armStall();
    try {
      await new Promise((resolve, reject) => {
        res.body.on("data", (c) => {
          done += c.length;
          const now = Date.now();
          if (total && now - last > 15000) {
            last = now;
            sendToast?.(`${note} ${Math.round((done / total) * 100)}%`);
          }
          armStall();
        });
        res.body.pipe(out);
        out.on("finish", resolve);
        out.on("error", reject);
        res.body.on("error", reject);
      });
    } finally {
      clearTimeout(stall);
    }
  }

  function extractZip(zip, dest) {
    return new Promise((resolve, reject) => {
      const p = spawn("powershell", ["-NoProfile", "-Command",
        `Expand-Archive -LiteralPath '${zip}' -DestinationPath '${dest}' -Force`], { windowsHide: true });
      p.on("exit", (code) => (code === 0 ? resolve() : reject(new Error("展開に失敗しました (" + code + ")"))));
      p.on("error", reject);
    });
  }

  async function installEngine() {
    const { exe, model } = resolveEngine();
    if (exe && model) return;
    phase = "installing";
    await fs.mkdir(downloadDir, { recursive: true });
    if (!exe) {
      sendToast?.("字幕: 推論エンジンをダウンロード中(約650MB・数分)…");
      const zip = path.join(downloadDir, "whisper-cuda.zip");
      await downloadFile(CAPTION_ZIP_URL, zip, "字幕: エンジン");
      sendToast?.("字幕: 展開中…");
      await extractZip(zip, downloadDir);
      await fs.rm(zip, { force: true });
    }
    if (!model) {
      sendToast?.("字幕: モデルをダウンロード中(約540MB)…");
      await downloadFile(CAPTION_MODEL_URL, path.join(downloadDir, MODEL_NAME), "字幕: モデル");
    }
    const again = resolveEngine();
    if (!again.exe) throw new Error("whisper-server.exe が見つかりません(zip の構造が想定外)");
  }

  function waitForCaptionServer(timeoutMs = 40000) {
    phase = "starting";
    const t0 = Date.now();
    return new Promise((resolve) => {
      const ping = async () => {
        try {
          const res = await fetch(`http://127.0.0.1:${CAPTION_PORT}/`, { signal: AbortSignal.timeout(1500) });
          if (res.status < 500) {
            phase = "ready";
            return resolve(true);
          }
        } catch { }
        if (Date.now() - t0 > timeoutMs) {
          phase = "error";
          phaseError = "server-timeout";
          return resolve(false);
        }
        setTimeout(ping, 500);
      };
      ping();
    });
  }

  async function prewarm() {
    try {
      phaseError = null;
      await installEngine();
      if (!ensureCaptionServer()) {
        phase = "error";
        phaseError = "engine-missing";
        return { error: "engine-missing" };
      }
      const ok = await waitForCaptionServer();
      return ok ? { ok: true } : { error: "server-timeout" };
    } catch (e) {
      phase = "error";
      phaseError = e.message;
      console.error("multiview: caption prewarm failed:", e.message);
      return { error: e.message };
    }
  }

  function wavFromPcm(pcm) {
    const h = Buffer.alloc(44);
    h.write("RIFF", 0);
    h.writeUInt32LE(36 + pcm.length, 4);
    h.write("WAVE", 8);
    h.write("fmt ", 12);
    h.writeUInt32LE(16, 16);
    h.writeUInt16LE(1, 20);
    h.writeUInt16LE(1, 22);
    h.writeUInt32LE(16000, 24);
    h.writeUInt32LE(32000, 28);
    h.writeUInt16LE(2, 32);
    h.writeUInt16LE(16, 34);
    h.write("data", 36);
    h.writeUInt32LE(pcm.length, 40);
    return Buffer.concat([h, pcm]);
  }

  async function transcribe(pcm) {
    const srv = ensureCaptionServer();
    if (!srv) throw new Error("engine-missing");
    const wav = wavFromPcm(pcm);
    const boundary = "----mv" + Date.now();
    const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="c.wav"\r\nContent-Type: audio/wav\r\n\r\n`);
    const tail = Buffer.from(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="response_format"\r\n\r\ntext\r\n--${boundary}--\r\n`);
    const res = await fetch(`http://127.0.0.1:${CAPTION_PORT}/inference`, {
      method: "POST",
      headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
      body: Buffer.concat([head, wav, tail]),
      // チャンクは 12 秒以下の音声。応答がこれ以上掛かるなら諦めて次へ
      // (取り残された 1 チャンクで字幕全体が止まらないように・v1 と同じ)
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`whisper HTTP ${res.status}`);
    let text = (await res.text()).trim();
    try { const j = JSON.parse(text); text = String(j.text ?? "").trim(); } catch { }
    return text;
  }

  async function pump() {
    if (busy) return;
    busy = true;
    try {
      while (queue.length) {
        const { slotId, pcm } = queue.shift();
        const t0 = Date.now();
        try {
          const text = await transcribe(pcm);
          state.lastLatencyMs = Date.now() - t0;
          state.transcribed++;
          state.lastText = text;
          const wc = getWm()?.webContentsFor(slotId);
          wc?.send("mv:player-caption", text.replace(/\s+/g, " "));
        } catch (e) {
          // 1 チャンク失敗で字幕全体を止めない(表示は前の内容のまま)
          log?.("caption chunk failed:", e?.message ?? e);
        }
      }
    } finally {
      busy = false;
    }
  }

  function enqueueChunk(slotId, abuf) {
    const pcm = Buffer.from(abuf ?? []);
    if (!pcm.length) return { ok: true };
    // 同一スロットの未処理チャンクは最新だけでよい(字幕は実時間優先)。
    // 追いつかない間に古い音を推論しても遅延が積み上がるだけなので捨てる。
    // 生成が追いついている(通常は 1 チャンク 0.3 秒程度)ときは捨ては起きない
    const i = queue.findIndex((q) => q.slotId === slotId);
    if (i >= 0) {
      queue[i] = { slotId, pcm };
      state.dropped++;
    } else {
      queue.push({ slotId, pcm });
    }
    pump();
    return { ok: true, queued: queue.length };
  }

  // 字幕ONの間、Twitch プレイヤーが負荷で一時停止したまま放置されないよう
  // 5 秒ごとに paused を見て自動再生する(推論スパイクの揺り戻し対策・v1 と同じ)
  setInterval(() => {
    if (!active) return;
    const wm = getWm();
    if (!wm) return;
    for (const { win } of wm.listWindows()) {
      if (!win || win.isDestroyed()) continue;
      if (!/kind=twitch/.test(win.webContents.getURL() ?? "")) continue;
      for (const f of win.webContents.mainFrame.framesInSubtree) {
        if (!/twitch\.tv/.test(f.url)) continue;
        Promise.race([
          f.executeJavaScript(`(() => { const v = document.querySelector("video"); if (v && v.paused && v.readyState >= 2) v.play().catch(() => {}); return true; })()`),
          new Promise((r) => setTimeout(() => r("timeout"), 2000)),
        ]).catch(() => { });
      }
    }
  }, 5000);

  ipcMain.handle("mv:caption:chunk", (_e, slotId, abuf) => enqueueChunk(slotId, abuf));
  ipcMain.handle("mv:caption:prewarm", () => prewarm());
  ipcMain.handle("mv:caption:status", () => ({
    phase, error: phaseError, queue: queue.length, active,
    ...state,
    engineFound: !!exeResolved, modelFound: !!modelResolved,
  }));
  ipcMain.on("mv:caption:active", (_e, on) => { active = !!on; });

  return {
    prewarm,
    enqueueChunk,
    status: () => ({ phase, error: phaseError, queue: queue.length, active, ...state }),
    kill: () => {
      try { captionSrv?.kill(); } catch { }
    },
  };
}

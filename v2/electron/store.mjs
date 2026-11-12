// store.mjs — 全状態の単一の真実(userData/state.json)。
// renderer は localStorage を持たず、main のこのクラス経由でのみ読み書きする。
// 複数窓の localStorage 同期(v1 で ⇥移動の受け渡しなどが絡んだ領域)を構造ごとなくす。
import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";

export function defaultPrefs() {
  return { autoOpen: true, voiceBoost: false, captions: false };
}

export function normalizeSlot(s) {
  const o = typeof s === "object" && s ? s : {};
  const kind = o.kind === "twitch" ? "twitch" : o.kind === "youtube" ? "youtube" : null;
  const rect =
    o.rect &&
    Number.isFinite(o.rect.x) && Number.isFinite(o.rect.y) &&
    Number.isFinite(o.rect.width) && Number.isFinite(o.rect.height) &&
    o.rect.width > 0 && o.rect.height > 0 // 負値は保存時に配置が壊れるので棄てる
      ? { x: Math.round(o.rect.x), y: Math.round(o.rect.y), width: Math.round(o.rect.width), height: Math.round(o.rect.height) }
      : undefined;
  return {
    id: typeof o.id === "string" && o.id ? o.id : randomUUID(),
    kind,
    videoId: kind === "youtube" ? String(o.videoId ?? "") : undefined,
    channel: kind === "twitch" && !o.video ? String(o.channel ?? "") : undefined,
    video: kind === "twitch" && o.video ? String(o.video) : undefined,
    label: String(o.label ?? ""),
    volume: Math.min(100, Math.max(0, Number.isFinite(o.volume) ? Math.round(o.volume) : 100)),
    listen: o.listen === true,
    chat: o.chat === true,
    wait: o.wait === true,
    // 窓を閉じてもカードは視聴中リストに残る(本人指示)。窓の開閉状態はこのフラグ
    open: o.open === false ? false : true,
    // 埋め込み不可(エラー101/150/153)が検知された YouTube 動画。以降は watch ページを
    // 直接窓に読む(YouTube のプレイヤーAPIは使えないが音声captureと字幕は効く)
    embedBlocked: o.embedBlocked === true,
    rect,
    syncStartTs: Number.isFinite(o.syncStartTs) ? o.syncStartTs : undefined,
    createdAt: Number.isFinite(o.createdAt) ? o.createdAt : Date.now(),
  };
}

// 矩形がどれかの作業領域と十分に重なる場合はそのまま(マルチモニター配置を許す)。
// どこにも重ならない(モニター構成の変更・画面外に飛んだ等)なら第1作業領域へ戻す。
// v1 で x=3000 の矩形が画面外に飛ぶ事故があった領域の防御
export function clampRect(rect, workAreas) {
  const MIN_W = 160;
  const MIN_H = 120;
  for (const wa of workAreas) {
    const x1 = Math.max(rect.x, wa.x);
    const y1 = Math.max(rect.y, wa.y);
    const x2 = Math.min(rect.x + rect.width, wa.x + wa.width);
    const y2 = Math.min(rect.y + rect.height, wa.y + wa.height);
    if (x2 - x1 >= MIN_W && y2 - y1 >= MIN_H) return rect;
  }
  const wa0 = workAreas[0] ?? { x: 0, y: 0, width: 1280, height: 800 };
  return {
    x: wa0.x + 32,
    y: wa0.y + 32,
    width: Math.min(rect.width, wa0.width - 64),
    height: Math.min(rect.height, wa0.height - 64),
  };
}

export class Store {
  constructor(file) {
    this.file = file;
    this.data = { slots: [], prefs: defaultPrefs() };
    this.subscribers = new Set();
  }

  async load() {
    try {
      const raw = JSON.parse(await fs.readFile(this.file, "utf8"));
      if (raw && Array.isArray(raw.slots)) {
        this.data = {
          slots: raw.slots.map(normalizeSlot).filter((s) => s.kind),
          prefs: { ...defaultPrefs(), ...(typeof raw.prefs === "object" && raw.prefs ? raw.prefs : {}) },
        };
        // 起動時は必ず無音(v1 の教訓: 前回 🔊ON で終えると、次回起動時に音声経路の
        // 準備が未整備で「ON 表示なのに無音」の幽霊状態になる。一律 false に戻す)
        let changed = false;
        for (const s of this.data.slots) {
          if (s.listen) {
            s.listen = false;
            changed = true;
          }
        }
        if (changed) await this.save();
      }
    } catch {
      // 初回はファイルが無い。そのまま既定値で始める
    }
  }

  async save() {
    await fs.writeFile(this.file, JSON.stringify(this.data, null, 2), "utf8");
  }

  subscribe(fn) {
    this.subscribers.add(fn);
    return () => this.subscribers.delete(fn);
  }

  emit() {
    for (const fn of this.subscribers) {
      try {
        fn(this.data);
      } catch (e) {
        // 購読側の例外で保存経路ごと止めない
        console.error("store subscriber error:", e?.message ?? e);
      }
    }
  }

  async mutate(fn) {
    await fn(this.data);
    await this.save();
    this.emit();
  }
}

// scripts/watch-core.mjs — ライブ監視のコアロジック(Web 版サーバと Electron 版で共有)
// 2026-10-11 実データで検証済みの経路:
//   YouTube: RSS 上位動画のページに itemprop="isLiveBroadcast" content="True" が出れば配信中
//            (VOD ではこの meta が存在しない。シグナルは HTML の ~770KB 位置に出るため 900KB まで読む)
//            channelId の解決は canonical リンク(HTML 中の "channelId" はサブチャンネルを指すことがある)
//   Twitch:  公式 Web と同じ GQL API(公開 Client-Id)。user.stream が null でなければ配信中

import { promises as fs } from "node:fs";
import path from "node:path";

export const UA_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  "Accept-Language": "ja,en;q=0.8",
};

export function parseWatchTarget(text) {
  const s = String(text ?? "").trim();
  if (!s) return null;
  let m = s.match(/youtube\.com\/channel\/(UC[\w-]{22})/);
  if (m) return { kind: "youtube", channelId: m[1], label: m[1] };
  // @handle は日本語などマルチバイト文字を含む(URL では percent エンコードされる)。
  // [\w.\-] だと英数字限定になって日本語ハンドル(@可否モカ 等)が弾かれるため、
  // URL として妥当な文字(RS 予約・区切り以外)を広く受け、ラベルは元の文字を使う
  m = s.match(/youtube\.com\/@([^/?&#]+)/);
  if (m) return { kind: "youtube", handle: decodeURIComponent(m[1]), label: "@" + decodeURIComponent(m[1]) };
  m = s.match(/^@([^/?&#]+)$/);
  if (m) return { kind: "youtube", handle: decodeURIComponent(m[1]), label: "@" + decodeURIComponent(m[1]) };
  m = s.match(/twitch\.tv\/([A-Za-z0-9_]{3,25})/);
  if (m) return { kind: "twitch", channel: m[1].toLowerCase(), label: m[1].toLowerCase() };
  if (/^[A-Za-z0-9_]{3,25}$/.test(s)) return { kind: "twitch", channel: s.toLowerCase(), label: s.toLowerCase() };
  return null;
}

async function fetchWithTimeout(url, opts = {}, ms = 10000) {
  // YouTube への要求にはログイン Cookie を付ける(付けていたら)。
  // メンバー限定の配信/動画は未ログインでは RSS・/streams・/live のどこにも
  // 現れないため、監視を「ユーザーに見える世界」に合わせる
  const headers = { ...opts.headers };
  if (youtubeCookieProvider && /(^|\.)youtube\.com$/.test(new URL(url).hostname)) {
    try {
      const cookie = await youtubeCookieProvider();
      if (cookie) headers.cookie = cookie;
    } catch { /* Cookie なしで続行 */ }
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    const res = await fetch(url, { ...opts, headers, signal: controller.signal });
    res.mvAbort = () => controller.abort();
    return res;
  } catch (e) {
    clearTimeout(timer);
    throw e;
  }
}

// main 側(app 起動後)から設定される。session.defaultSession から Cookie 文字列を返す
let youtubeCookieProvider = null;
export function setYoutubeCookieProvider(fn) { youtubeCookieProvider = fn; }

async function resolveChannelId(item, onItemChanged) {
  // handle はマルチバイト文字を含む可能性があるため URL エンコードして要求する
  const res = await fetchWithTimeout(`https://www.youtube.com/@${encodeURIComponent(item.handle)}`, { headers: UA_HEADERS });
  const text = await res.text();
  const m = text.match(/<link rel="canonical" href="[^"]*\/channel\/(UC[\w-]{22})"/)
    ?? text.match(/"externalId":"(UC[\w-]{22})"/);
  if (!m) return false;
  item.channelId = m[1];
  await onItemChanged();
  return true;
}

const liveCache = new Map(); // videoId → { at, state } 3分キャッシュ(判定の帯域削減)

// 動画の状態判定: ライブ中(isLiveNow:true)と配信予定(upcomingEventData+開始時刻)を
// 1 回のページ読みで両方取る。
// 注意: itemprop="isLiveBroadcast" は配信終了後のアーカイブにも True が残り続けるため
// 使えない(これで「終わった配信が配信開始」と誤検知した)
async function ytVideoState(videoId) {
  const cached = liveCache.get(videoId);
  if (cached && Date.now() - cached.at < 3 * 60_000) return cached.state;
  const state = { live: false, upcoming: false, startTs: null, determined: false, unplayable: false };
  const res = await fetchWithTimeout(`https://www.youtube.com/watch?v=${videoId}`, { headers: UA_HEADERS }, 15000);
  if (res.ok && res.body) {
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    try {
      while (buf.length < 900_000) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const live = buf.match(/"isLiveNow":(true|false)/);
        if (live) {
          state.live = live[1] === "true";
          state.determined = true;
        }
        // 再生できない動画(メンバー限定/削除済み/地域制限など)。embed は onError を
        // 出さず黒画面のままになるタイプがあるため、main 側から通知するのに使う
        const pb = buf.match(/"playabilityStatus":\{"status":"([A-Z_]+)"/);
        if (pb && pb[1] !== "OK") {
          state.unplayable = true;
          state.determined = true;
        }
        if (buf.includes("upcomingEventData")) state.upcoming = true;
        if (!state.startTs) {
          const ts = buf.match(/"startTimestamp":"([^"]+)"/);
          if (ts) state.startTs = Math.round(Date.parse(ts[1]) / 1000);
        }
        if (live) break; // isLiveNow が確定したら十分(予定枠なら最後まで読む)
      }
    } finally {
      try { await reader.cancel(); } catch { /* 既に閉じている */ }
      // cancel だけだと undici 内部の assert(!this.paused)(ソケット切断とのレース)
      // で主プロセスが落ちることがあるため、接続ごと破棄する
      res.mvAbort?.();
    }
  }
  // 確定した判定は 3 分キャッシュ。シグナル無し(制限ページ等の不確定)は
  // 実質 60 秒で再判定する(誤った false を長く引きずらない)
  liveCache.set(videoId, { at: Date.now() - (state.determined ? 0 : 120_000), state });
  return state;
}

// 再生可能性の確認(open 時の黒画面防止用。ytVideoState と同じキャッシュを使う)
export async function ytPlayability(videoId) {
  return ytVideoState(videoId);
}

async function checkYouTube(item, onItemChanged) {
  if (!item.channelId) {
    try {
      if (!(await resolveChannelId(item, onItemChanged))) return { live: null };
    } catch {
      return { live: null };
    }
  }
  // ① /live ページ: 配信中ならその動画が最初の videoId として現れる。
  // RSS は反映が遅く、配信予定枠が新規投稿で上位から押し出されると
  // 上位4本の検知窓から外れるため、ここで確定させる
  try {
    const res = await fetchWithTimeout(`https://www.youtube.com/channel/${item.channelId}/live`, { headers: UA_HEADERS }, 15000);
    if (res.ok && res.body) {
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      let vid = null;
      try {
        // 最初の videoId はページ深部(~1.5MB 位置)にあるため上限は広めに取る
        while (buf.length < 1_800_000) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          const m = buf.match(/"videoId":"([\w-]{11})"/);
          if (m) { vid = m[1]; break; }
        }
      } finally {
        try { await reader.cancel(); } catch { /* 既に閉じている */ }
        res.mvAbort?.();
      }
      if (vid) {
        const st = await ytVideoState(vid);
        if (st.live) return { live: true, videoId: vid };
      }
    }
  } catch { /* RSS 経由で続行 */ }
  try {
    // アーカイブ一覧とキャッシュを共有した取得(重複叩きによる 404/500 を避ける)。
    // ライブ/予定枠は最新4本まで確認(重複投稿で枠が押し出されても検知できるように)。
    // 動画ページ判定は 3分キャッシュで、毎分のフル取得を避けてレート制限を招かない
    const entries = await fetchChannelRss(item.channelId);
    let upcomingStartTs = null;
    let upcomingVideoId = null;
    for (const entry of entries.slice(0, 4)) {
      const st = await ytVideoState(entry.videoId);
      if (process.env.MULTIVIEW_LOG === "1") {
        console.log(`[watch] ${item.label} ${entry.videoId} live=${st.live} upcoming=${st.upcoming} startTs=${st.startTs}`);
      }
      if (st.live) return { live: true, videoId: entry.videoId };
      // 予定枠(upcomingEventData+開始時刻あり)を1つ記録。videoId も返して
      // 監視パネルから待機枠を開けるようにする
      if (!upcomingStartTs && st.upcoming && st.startTs) {
        upcomingStartTs = st.startTs;
        upcomingVideoId = entry.videoId;
      }
    }
    // 予定枠は /streams から全件列挙する(複数枠対応・RSS 上位から押し出されても出る)。
    // RSS 経由で precise な開始時刻が取れていればそちらを主情報にする
    const upcomings = await ytUpcomingStreams(item.channelId).catch(() => []);
    if (upcomingStartTs) {
      return { live: false, upcoming: true, startTs: upcomingStartTs, videoId: upcomingVideoId, upcomings };
    }
    if (upcomings.length) {
      return { live: false, upcoming: true, videoId: upcomings[0].videoId, upcomings };
    }
    return { live: false };
  } catch {
    return { live: null };
  }
}

async function checkTwitch(item) {
  try {
    // item.channel は parseWatchTarget で [a-z0-9_] に制限済みなのでクエリ埋め込みは安全
    const res = await fetchWithTimeout("https://gql.twitch.tv/gql", {
      method: "POST",
      headers: { ...UA_HEADERS, "Client-Id": "kimne78kx3ncx6brgo4mv6wki5h1ko", "Content-Type": "application/json" },
      body: JSON.stringify({ query: `{ user(login: "${item.channel}") { login stream { id } } }` }),
    }, 15000);
    if (!res.ok) return { live: null };
    const data = await res.json();
    return { live: !!data?.data?.user?.stream };
  } catch {
    return { live: null };
  }
}

// ── アーカイブ閲覧・時間同期用 ────────────────

const rssCache = new Map(); // channelId → { at, entries }(ライブチェック用・RSS形式)
const videosTabCache = new Map(); // channelId → { at, entries }(アーカイブ一覧用・動画タブ形式)
const startTsCache = new Map(); // videoId → epoch seconds

// /streams ページから配信予定(待機枠)を全件列挙する。予定バッジは
// animationActivationTargetId に自分の videoId を持っているのでそれで直接ペアにする
// (セグメント近似だと近傍の通常動画を誤検出する)。開始時刻は epoch でなく
// ページ表示(「10/17(金) 21:00」等)のまま返す
export async function ytUpcomingStreams(channelId) {
  const key = `up:${channelId}`;
  const cached = videosTabCache.get(key);
  if (cached && Date.now() - cached.at < 60_000) return cached.entries;
  const res = await fetchWithTimeout(`https://www.youtube.com/channel/${channelId}/streams`, { headers: UA_HEADERS }, 20000);
  if (!res.ok || !res.body) return [];
  const text = await res.text();
  // バッジ → videoId
  const ids = [...text.matchAll(/"text":"配信予定","badgeStyle":"[^"]*","animationActivationTargetId":"([\w-]{11})"/g)]
    .map(m => m[1]);
  // 各動画のタイトル/日付表示はサムネの区間から取る
  const thumbs = [...text.matchAll(/"url":"[^"]*\/vi\/([\w-]{11})\//g)];
  const list = [];
  const seen = new Set();
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    // タイトル/日付は「その動画の最後のサムネ」から次のサムネまでの区間にある
    // (最初のサムネの区間は別解像度のサムネまでで途切れる)
    let idx = -1;
    for (let i = thumbs.length - 1; i >= 0; i--) {
      if (thumbs[i][1] === id) { idx = i; break; }
    }
    const seg = idx >= 0
      ? text.slice(thumbs[idx].index, thumbs[idx + 1]?.index ?? thumbs[idx].index + 12000)
      : "";
    const title = seg.match(/"content":"([^"]{10,300})"/)?.[1];
    const dateText = seg.match(/"text":"(\d{1,2}\/\d{1,2}[^"]*)"/)?.[1]
      ?? seg.match(/"text":"(\d{4}\/\d{1,2}\/\d{1,2}[^"]*)"/)?.[1] ?? "";
    list.push({ videoId: id, title: title ?? "", dateText });
  }
  videosTabCache.set(key, { at: Date.now(), entries: list });
  return list;
}

// チャンネル RSS の取得(ライブチェックとアーカイブ一覧の共有キャッシュ・5分)。
// YouTube は同一 URL を短時間に重複して叩くと 404/500 を返すことがあるため、
// 1 回リトライし、キャッシュがあれば古いものでもフォールバックに使う
async function fetchChannelRss(channelId) {
  const cached = rssCache.get(channelId);
  if (cached && Date.now() - cached.at < 5 * 60_000) return cached.entries;
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetchWithTimeout(`https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`, { headers: UA_HEADERS }, 15000);
      if (res.ok) {
        const xml = await res.text();
        const entries = [...xml.matchAll(/<entry>[\s\S]*?<yt:videoId>([\w-]{11})<\/yt:videoId>[\s\S]*?<title>([\s\S]*?)<\/title>[\s\S]*?<published>([^<]+)<\/published>[\s\S]*?<\/entry>/g)]
          .map(m => ({ videoId: m[1], title: m[2].trim(), published: m[3] }));
        rssCache.set(channelId, { at: Date.now(), entries });
        return entries;
      }
      lastErr = new Error(`RSS ${res.status}`);
    } catch (e) {
      lastErr = e;
    }
    // 間欠的な 404/500 に対するバックオフ付きリトライ
    await new Promise(r => setTimeout(r, 1500 * (attempt + 1)));
  }
  // 取得失敗でも古いキャッシュがあればそれを使う(アーカイブ一覧が空にならないように)
  if (cached) return cached.entries;
  throw lastErr;
}

// チャンネルの最近の動画(動画タブ /videos から抽出・ショートは含まれない)。
// RSS はショートが混ざるためアーカイブ一覧には使わない。5 分キャッシュ。
// 取得に失敗したら RSS にフォールバック(ショート混入は許容)
export async function ytRecentVideos(channelId) {
  const cached = videosTabCache.get(channelId);
  if (cached && Date.now() - cached.at < 5 * 60_000) return cached.entries;
  let entries = null;
  try {
    const res = await fetchWithTimeout(`https://www.youtube.com/channel/${channelId}/videos`, { headers: UA_HEADERS }, 20000);
    if (res.ok && res.body) {
      const text = await res.text();
      // サムネ(動画1枠につき複数解像度がある)から「次のサムネまで」の区間に
      // その動画の長さバッジ・タイトル・バッジが入る。区間単位で解析する。
      // メンバー限定動画は長さバッジを持つまま一覧に現れるが、同じ区間に
      // BADGE_MEMBERS_ONLY が入るので区別できる(未加入だと再生不可なので除外)
      const thumbs = [...text.matchAll(/"url":"[^"]*\/vi\/([\w-]{11})\//g)];
      const list = [];
      const seen = new Set();
      for (let i = 0; i < thumbs.length && list.length < 15; i++) {
        const id = thumbs[i][1];
        if (seen.has(id)) continue;
        const seg = text.slice(thumbs[i].index, thumbs[i + 1]?.index ?? thumbs[i].index + 12000);
        const dur = seg.match(/"text":"(\d+:[\d:]+)"/);
        const title = seg.match(/"content":"([^"]{10,300})"/);
        if (!dur || !title) continue;
        seen.add(id);
        if (seg.includes("BADGE_MEMBERS_ONLY")) continue;
        list.push({ videoId: id, duration: dur[1], title: title[1] });
      }
      if (list.length) entries = list;
    }
  } catch { /* フォールバックへ */ }
  if (!entries) {
    // 失敗(null)はキャッシュしない:失敗結果の空配列を5分保持するとアーカイブ
    // 一覧が最長5分空表示のままになる。次の要求で再取得させる
    entries = await fetchChannelRss(channelId).catch(() => null);
  }
  if (entries) videosTabCache.set(channelId, { at: Date.now(), entries });
  return entries ?? [];
}

// Twitch のアーカイブ(VOD)一覧。ライブ判定と同じ Client-Id で GQL の ad-hoc クエリ
export async function twRecentVideos(channel) {
  const key = `tw:${channel}`;
  const cached = videosTabCache.get(key);
  if (cached && Date.now() - cached.at < 5 * 60_000) return cached.entries;
  const res = await fetchWithTimeout("https://gql.twitch.tv/gql", {
    method: "POST",
    headers: { ...UA_HEADERS, "Client-Id": "kimne78kx3ncx6brgo4mv6wki5h1ko", "Content-Type": "application/json" },
    body: JSON.stringify({
      query: `query($login: String!) { user(login: $login) { videos(first: 15, type: ARCHIVE) { edges { node { id title publishedAt lengthSeconds } } } } }`,
      variables: { login: channel },
    }),
  }, 15000);
  const data = await res.json();
  const edges = data?.data?.user?.videos?.edges ?? [];
  const entries = edges.map(e => ({ videoId: String(e.node.id), title: e.node.title, published: e.node.publishedAt }));
  videosTabCache.set(key, { at: Date.now(), entries });
  return entries;
}

// 動画の配信開始時刻(watch ページの startTimestamp・エポック秒)。アーカイブの時間同期の基準。
// ライブ配信中/アーカイブ両方で入る。1 日キャッシュ。
// ページは 1.5MB 超(丸ごと text() にするとメインプロセスが一瞬詰まる)なので
// ストリーミングで読んで見つかり次第打ち切る
export async function ytVideoStartTs(videoId) {
  const cached = startTsCache.get(videoId);
  if (cached !== undefined) return cached;
  const res = await fetchWithTimeout(`https://www.youtube.com/watch?v=${videoId}`, { headers: UA_HEADERS }, 20000);
  let sec = null;
  if (res.ok && res.body) {
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    try {
      while (buf.length < 1_200_000) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const m = buf.match(/"startTimestamp":"([^"]+)"/);
        if (m) { sec = Math.round(Date.parse(m[1]) / 1000); break; }
      }
    } finally {
      try { await reader.cancel(); } catch { /* 既に閉じている */ }
      // cancel だけだと undici 内部の assert(!this.paused)(ソケット切断とのレース)
      // で主プロセスが落ちることがあるため、接続ごと破棄する
      res.mvAbort?.();
    }
  }
  if (sec !== null) startTsCache.set(videoId, sec);
  return sec;
}

// 配信ソース(スロット/ビュー)の比較キー。YouTube は動画ID、Twitch は
// チャンネル(VOD は VOD ID)で一意化する。Electron main のビュー(mvKey)と
// 監視対象(watch.json の item)の突き合わせに使う
export function sourceKeyOf(item) {
  return item.kind === "youtube" ? `y:${item.videoId}` : (item.video ? `t:${item.video}` : `t:${item.channel}`);
}

// source が managers(各窓の { views: Map<slotId, { mvKey }> })のどれかで
// 既に開いているか。OS 通知を出すか(配信開始を窓内の表示だけで済ませるか)の判定用
export function isSourceOpenInView(source, managers) {
  const key = sourceKeyOf(source);
  for (const m of managers) {
    for (const view of m.views.values()) {
      if (view.mvKey === key) return true;
    }
  }
  return false;
}

// 監視マネージャ: リスト永続化 + 60 秒キャッシュ付きのライブチェック
export class WatchManager {
  constructor(watchFile, crypto) {
    this.watchFile = watchFile;
    this.crypto = crypto;
    this.list = [];
    this.cache = { items: null, checkedAt: 0 };
    this.checking = null;
  }

  async load() {
    try {
      const raw = JSON.parse(await fs.readFile(this.watchFile, "utf8"));
      this.list = Array.isArray(raw) ? raw : [];
    } catch {
      this.list = [];
    }
    return this.list;
  }

  save() {
    return fs.mkdir(path.dirname(this.watchFile), { recursive: true })
      .then(() => fs.writeFile(this.watchFile, JSON.stringify(this.list, null, 2), "utf8"));
  }

  async add(url) {
    const target = parseWatchTarget(url);
    if (!target) return { error: "対応していない URL です。YouTube のチャンネル URL(@handle または /channel/UC…)か Twitch のチャンネル URL を指定してください。" };
    const dup = this.list.find(w =>
      (target.kind === "youtube" && w.kind === "youtube" && (w.channelId && w.channelId === target.channelId || w.handle && w.handle === target.handle))
      || (target.kind === "twitch" && w.kind === "twitch" && w.channel === target.channel));
    if (dup) return { list: this.list, duplicate: dup.id };
    const item = { id: this.crypto.randomUUID(), ...target };
    this.list.push(item);
    await this.save();
    this.cache = { items: null, checkedAt: 0 };
    return { list: this.list, added: item.id };
  }

  async remove(id) {
    const before = this.list.length;
    this.list = this.list.filter(w => w.id !== id);
    if (this.list.length === before) return null;
    await this.save();
    this.cache = { items: null, checkedAt: 0 };
    return this.list;
  }

  async check() {
    if (this.cache.items && Date.now() - this.cache.checkedAt < 60_000) return this.cache;
    if (!this.checking) {
      this.checking = (async () => {
        const items = [];
        try {
          for (const item of this.list) {
            // チャンネル間に小休止を入れる(起動直後のバーストで YouTube に制限されないように)
            if (items.length) await new Promise(r => setTimeout(r, 250));
            const r = item.kind === "youtube" ? await checkYouTube(item, () => this.save()) : await checkTwitch(item);
            items.push({
              id: item.id,
              kind: item.kind,
              label: item.label,
              channel: item.kind === "youtube" ? (item.handle ? "@" + item.handle : item.channelId) : item.channel,
              ...r,
            });
          }
          this.cache = { items, checkedAt: Date.now() };
        } finally {
          // 例外が起きても checking を必ず解放する(解放しないと監視が永久に死ぬ)
          this.checking = null;
        }
      })();
    }
    await this.checking;
    return this.cache;
  }
}

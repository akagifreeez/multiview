// parse-source.mjs — 貼り付けテキストを視聴ソースへ変換。
// v1 app.js(parseSource)から移植。10-28 対抗レビューで修正済みの正規表現を含む。
const YT_ID_RE = /^[\w-]{11}$/;
const YT_URL_RES = [
  /youtu\.be\/([\w-]{11})/,
  // v= は先頭パラメータか & の直後に限る(旧の [^#]*v= は nov= のような
  // 部分的なパラメータ名を v= と誤認して後続の値を動画IDとして掴んだ)
  /youtube\.com\/(?:watch\?(?:[^#]*&)?v=|live\/|shorts\/|embed\/)([\w-]{11})/,
];
const TW_URL_RE = /twitch\.tv\/([A-Za-z0-9_]{3,25})/;

export function parseSource(text) {
  const s = String(text ?? "").trim();
  if (!s) return null;
  // Twitch VOD(twitch.tv/videos/12345678)。channel より先に判定する
  const vod = s.match(/twitch\.tv\/videos\/(\d{5,15})/);
  if (vod) return { kind: "twitch", video: vod[1], channel: null };
  // /videos/<ID桁数外> は VOD 判定から落ちるため、素通しだとチャンネル名
  // "videos" として開けてしまう。存在しない窓になるので非対応(null)で弾く
  if (/twitch\.tv\/videos\//.test(s)) return null;
  const tw = s.match(TW_URL_RE);
  if (tw) return { kind: "twitch", channel: tw[1].toLowerCase() };
  if (YT_ID_RE.test(s)) return { kind: "youtube", videoId: s };
  for (const re of YT_URL_RES) {
    const m = s.match(re);
    if (m) return { kind: "youtube", videoId: m[1] };
  }
  return null;
}

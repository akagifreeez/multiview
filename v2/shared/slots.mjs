// slots.mjs — スロットとソースの突き合わせ(純関数)。
// 突き合わせは必ずこの関数経由にすること。「video === video / channel === channel」を
// 素に書くと未定義同士の比較が真になり、別チャンネルなのに「開いている」と誤判定
// する(Twitch の複数窓ができなかった実バグの原因)。
export function isSourceInSlots(slots, source) {
  return slots.some((s) => {
    if (source.kind === "youtube") {
      return !!source.videoId && s.kind === "youtube" && s.videoId === source.videoId;
    }
    if (source.kind === "twitch") {
      if (source.video) return s.kind === "twitch" && s.video === source.video;
      return !!source.channel && s.kind === "twitch" && s.channel === source.channel;
    }
    return false;
  });
}

# Multiview

YouTube と Twitch の配信を複数窓で同時視聴するためのローカルツール。単一の HTML ページで、URL を貼るだけで埋め込みプレイヤーを並べる。

## 起動

```bash
node scripts/serve.mjs          # 既定ポート 8813
node scripts/serve.mjs 9000     # ポート指定
```

`http://localhost:8813/` を開く。Twitch の埋め込みは `parent=ホスト名` 指定が必須のため、`index.html` を `file://` で直接開いても動かない — 必ずこのサーバ経由で開くこと。

## 使い方

1. 「追加」で窓を増やす
2. 入力欄に URL を貼って「開く」
3. 窓にマウスを重ねると再読み込み・URL 差し替え・削除の操作が出る
4. 上の 1/2/3 で列数を切り替える
5. 窓の状態はブラウザに保存され、再読み込みで復元される

対応する URL 形式:

- YouTube: `watch?v=` / `youtu.be/` / `/live/` / `/shorts/` の各 URL、または 11 文字の動画 ID
- Twitch: `https://www.twitch.tv/チャンネル名`、またはチャンネル名

## 設計上の制約

- **音声は各窓のプレイヤーで個別に操作する**。iframe 内のプレイヤーはページ側から制御できないため、全窓をミュート付きで開き、聞きたい窓だけプレイヤーのミュート解除ボタンを押す運用を既定にしている。
- **埋め込みを許可していない YouTube チャンネルの配信は視聴できない**(真っ白になる)。正式な埋め込み手段では回避不可。
- **YouTube の `@ハンドル` 形式の URL には対応していない**。配信中の動画ページ(`/live/` や `watch?v=`)の URL を貼ること。
- **Twitch の埋め込みは localhost 配信が必須**(上記)。

## 実装メモ

- 依存ゼロ(node 標準モジュールのみの静的サーバ + vanilla HTML/CSS/JS)
- 埋め込み URL は `app.js` の `buildEmbedUrl` で組み立て。YouTube は `youtube-nocookie.com` + `autoplay=1&mute=1`、Twitch は `player.twitch.tv` + `parent=location.hostname`
- UI は Apple HIG 準拠のトークン(`style.css` の `:root`)から構築。light/dark 両対応(OS 設定に追従)

## 📜 更新ログ

- 2026-10-11: 初版。YouTube/Twitch の 2 窓同時再生・列数切替・状態復元・エラー表示を実走検証済み(In-app Browser で YouTube 実再生と Twitch プレイヤー読み込みを確認)。

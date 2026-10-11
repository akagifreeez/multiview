# Multiview

YouTube と Twitch の配信を複数窓で同時視聴するためのローカルツール。URL を貼って窓に並べるほか、チャンネルを事前登録しておくと配信開始を検知して自動で窓に開き、聞きたい窓をワンクリックで切り替える音量ミキサーを持つ。

## 起動

```bash
node scripts/serve.mjs          # 既定ポート 8813
node scripts/serve.mjs 9000     # ポート指定
```

`http://localhost:8813/` を開く。Twitch の埋め込みは `parent=ホスト名` 指定が必須のため、`index.html` を `file://` で直接開いても動かない — 必ずこのサーバ経由で開くこと。

## 機能

**窓の管理**

- 「追加」で窓を増やし、YouTube の動画 URL(`watch?v=` / `youtu.be` / `/live/` / `/shorts/` / 11 文字 ID)か Twitch のチャンネル URL を貼って開く
- 上の 1/2/3 で列数を切り替える。窓の状態はブラウザに保存され、再読み込みで復元される
- 窓にマウスを重ねると再読み込み・URL 差し替え・削除の操作が出る

**音量ミキサー(左上のスピーカーボタン)**

- 「聞く」を押した窓だけ音が出て、他の窓は自動でミュートになる(exclusive listen)。ワンクリックで聞く窓を切り替えられる
- 聞いている窓では音量スライダーが出る(0-100)
- 制御は各プレイヤーの公式 postMessage API(YouTube: `mute/unMute/setVolume`、Twitch: `setVolume` 0-1)で行う

**ライブ監視(ツールバーの「監視」)**

- チャンネル URL(YouTube の `@handle`・`/channel/UC…`、Twitch のチャンネル)を登録すると、配信開始を検知してトーストで通知し、このウィンドウに自動で開く(チェックボックスで無効化可)
- 監視リストはサーバ側(`data/watch.json`)に保存され、全ウィンドウで共有される
- 確認は 60 秒間隔のキャッシュ付きで、ページを開いている間だけ走る
- 判定方法(2026-10-11 実データで検証): YouTube は RSS 最新動画の `itemprop="isLiveBroadcast" content="True"`、Twitch は公式 GQL API の `user.stream`

**複数ウィンドウ(ツールバーの「+ ウィンドウ」)**

- 新しいウィンドウは独立したプロファイル(`?p=2`、`?p=3`…)として開き、窓の構成がそれぞれ別になる。各ウィンドウでライブ自動オープンも独立して動く

**メモリと帯域**

- 画面外の iframe は `loading="lazy"` で遅延読み込み
- Twitch の窓は幅に応じて品質を自動指定(420px 未満→360p、680px 未満→480p、1120px 未満→720p、それ以上→auto)。YouTube は品質指定 API が廃止済みのため対象外

## 設計上の制約

- **音声は exclusive listen 方式**。複数窓を同時に鳴らすことは postMessage API の範囲でも可能だが、既定の UI は 1 窓のみ
- **埋め込みを許可していない YouTube チャンネルの配信は視聴できない**(真っ白になる)。正式な埋め込み手段では回避不可
- **Twitch の窓ごとフルスクリーン・品質の手動変更はライブ配信中のみ有効**(オフライン チャンネルでは品質リスト自体が存在しない)
- **広告は埋め込みプレイヤーの仕様に従う**。localhost の HTML からは他オリジンの通信を止められないため、広告ブロックはデスクトップアプリ化(Electron/Tauri の webRequest ブロック)が前提となる

## 実装メモ

- 依存ゼロ(node 標準モジュールのみの静的サーバ + vanilla HTML/CSS/JS)
- `app.js` — スロット管理・音量ミキサー・品質連動。`watch.js` — 監視パネルとポーリング。`scripts/serve.mjs` — 静的配信 + 監視 API(ループバックのみ listen)
- iframe 内プレイヤーへの操作は `{"event":"command","func":…,"args":[…]}` 形式の postMessage。YouTube は iframe の src に `enablejsapi=1&origin=<親オリジン>` が必要
- UI は Apple HIG 準拠のトークン(`style.css` の `:root`)から構築。light/dark 両対応(OS 設定に追従)

## 📜 更新ログ

- 2026-10-11: 初版(単一 HTML で YouTube/Twitch を多窓表示)。
- 2026-10-11: 第2版。音量ミキサー(postMessage 実走確認: 聞く窓 muted:false・他 muted:true)・ライブ監視と自動オープン(TBS NEWS DIG の実配信で検知→自動追加を確認)・プロファイルによる複数ウィンドウ(`?p=2` で独立動作を確認)・Twitch 窓サイズ連動品質・lazy 読み込み。

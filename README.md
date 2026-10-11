# Multiview

YouTube と Twitch の配信を複数窓で同時視聴するローカルツール。URL を貼って窓に並べるほか、チャンネルを事前登録しておくと配信開始を検知して自動で窓に開き、聞きたい窓をワンクリックで切り替える音量ミキサーを持つ。Web 版(ブラウザタブで動く軽量版)と Electron 版(広告ブロック・常駐監視付きデスクトップアプリ)がある。

## 起動

**Web 版**(依存は node だけ):

```bash
node scripts/serve.mjs          # 既定ポート 8813
```

`http://localhost:8813/` を開く。Twitch の埋め込みは `parent=ホスト名` 指定が必須のため `file://` 直接オープンでは動かない。

**Electron 版**(デスクトップアプリ):

```bash
npm install
npm run desktop
```

内蔵サーバ(ポート 8813・ループバックのみ)を立てて読み込むため `file://` の制約がない。全ウィンドウを閉じてもトレイに常駐してライブ監視を続け、配信開始を OS 通知する。デバッグ用に `--shot=path.png`(最初の窓を撮影して終了)と `--probe`(IPC と adblock の動作確認を出力して終了)を付けられる。

- Electron 版は 1 ウィンドウ = 1 プロファイル。「+ ウィンドウ」でメインプロセスが新しい BrowserWindow を作る
- トレイの「終了」で完全に止まる
- **ポート 8813 は Web 版と共用**。同時に両方は起動できない(Electron 版を優先して使う)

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

**Electron 版の広告ブロックの範囲**:

- session.webRequest で生成広告・計測ドメイン(doubleclick、googlesyndication 等)を確実にブロックする
- YouTube の広告セグメントは videoplayback リクエストから `ctier` パラメータを除去してスキップする(**ベストエフォート**。YouTube 側の仕様変更で効かなくなりうる)
- Twitch の広告は SSAI(サーバー側広告挿入)で本体と同じ経路から配られるため、現状はブロック対象外

## 実装メモ

- フロントエンドは Web/Electron 共通(index.html + app.js + watch.js)。デスクトップ固有の部分は `window.multiview`(preload が公開する IPC ブリッジ)の有無で分岐する
- `scripts/watch-core.mjs` — ライブ判定のコア(Web 版サーバと Electron 版で共有)。`scripts/serve.mjs` — 静的配信 + 監視 API(直接実行時は CLI、Electron からは `startServer()` として利用)
- `electron/main.mjs` — ウィンドウ管理・adblock(webRequest)・常駐監視・OS 通知・トレイ。`electron/preload.cjs` — contextBridge
- iframe 内プレイヤーへの操作は `{"event":"command","func":…,"args":[…]}` 形式の postMessage。YouTube は iframe の src に `enablejsapi=1&origin=<親オリジン>` が必要
- **Electron で `file://` で読むと YouTube embed がエラー 153 になる**ため、内蔵サーバ経由の `http://127.0.0.1:8813` で読む(ポート固定 = localStorage の origin が不変)
- UI は Apple HIG 準拠のトークン(`style.css` の `:root`)から構築。light/dark 両対応(OS 設定に追従)

## 📜 更新ログ

- 2026-10-11: 初版(単一 HTML で YouTube/Twitch を多窓表示)。
- 2026-10-11: 第2版。音量ミキサー(postMessage 実走確認: 聞く窓 muted:false・他 muted:true)・ライブ監視と自動オープン(TBS NEWS DIG の実配信で検知→自動追加を確認)・プロファイルによる複数ウィンドウ(`?p=2` で独立動作を確認)・Twitch 窓サイズ連動品質・lazy 読み込み。
- 2026-10-11: 第3版(デスクトップアプリ化)。Electron 版を追加: 内蔵サーバ(`file://` の YouTube エラー 153 を回避)・webRequest による広告ブロック(実ブロックを probe で確認)・トレイ常駐と OS 通知・通知クリックで窓を開いて自動再生・1 ウィンドウ=1 プロファイル。監視ロジックは watch-core.mjs に分離して Web/Electron 共通化。TBS NEWS DIG の実配信で「起動→検知→自動オープン→ライブ再生」まで確認。
- 2026-10-11: 第4版(WebContentsView 化)。デスクトップ版のプレイヤーを「窓ごとに独立した webContents(WebContentsView)」へ変更。メインページは UI のみを描画し、スロット矩形を IPC で送ってビューを配置する。音声の exclusive listen はビュー単位のミュートで実現し、**窓単位の音声キャプチャ(自動音声切替の分析)が可能になった**(ビュー内オシレーターで通路を実証: 分析レベル -46.4dB・ビュー側ミュートは分析に影響しない)。スロット UI は上端バー形式に統一(ホバーオーバーレイ廃止)。Twitch 窓のビュー描画・バー UI・聞く切替を実物で確認。`player.html`(ビュー用プレイヤーページ)を新設。実測の知見: YouTube は音あり autoplay を自分で拒否するため `playVideo` の明示送信が要る(player.html の kick)、`capturePage` は WebContentsView では画面外だと失敗する。

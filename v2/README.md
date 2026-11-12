# Multiview v2(作り直し版)

YouTube/Twitch を窓ごとに視聴するデスクトップ専用アプリ。**1配信=1つのOS窓**で、位置合わせやドラッグ/スナップはOSの標準挙動に完全に委任しています(v1のWebContentsView位置同期機構は存在しません)。

旧版(v1)はリポジトリルートに残っています。移行期間は両方を並走させ、移行完了は別途判断します。

## 起動

```bash
cd v2
npm install
npm start            # 開発実行(既定ポート 8813)
```

## 構成

```
electron/main.mjs      ライフサイクル/トレイ/通知/単一インスタンス
electron/store.mjs     状態の単一の真実(userData/state.json)。rendererにlocalStorageは無い
electron/windows.mjs   1スロット=1BrowserWindow(生成/破棄/矩形保存/クランプ/右クリックメニュー)
electron/audio.mjs     player窓の音声capture ID(コントロール窓のrendererがtab-captureする)
electron/captions.mjs  ローカルwhisper字幕(推論は直列キュー+最新チャンク優先)
electron/adblock*.mjs  EasyList+ABPJFブロック+videoplaybackのctier除去
control/               コントロール窓(視聴中/監視/アーカイブ/同期/設定のサイドバーUI)
player/player.html     動画+チャット(player窓の中身)
shared/watch-core.mjs  ライブ判定コア(v1から焼き直し)
server.mjs             静的配信+/api/status・/api/set-slots(file://のYouTubeエラー153回避のためHTTP必須)
```

## v1からの主な違い

- **窓=OS窓**: ドラッグ/リサイズ/スナップ/前面化はWindows標準。自前実装(自由配置・スナップ・⇥移動)は廃止。スクロール時の1フレームずれという構造問題も消えた
- **Web版廃止**: デスクトップ専用
- **音声**: 全player窓をElectron層でmutedに保ち、コントロール窓がtab-captureしてGainNode/EQ経由でのみ出す。🔊はトグルで複数窓同時可
- **字幕**: 推論を1件ずつ直列処理し、同一窓の未処理チャンクは最新だけ残す(推論スパイクでTwitchの低遅延バッファを枯渇させない構造対策)
- **状態はmainプロセス管理**(userData/state.json)。v1の監視リスト(data/watch.json)は初回起動時に自動引き継ぎ
- **チャット**: Twitch popoutはiframe不可のため、窓内の指定矩形にWebContentsViewを重せる。リンクは既定ブラウザで開く
- コントロール窓を閉じるとトレイに常駐(終了はトレイ→終了)

## 検証フラグ(開発用)

```
MULTIVIEW_PORT=8814   userDataをtest-8814に分離して起動
--shot-all=dir [--views=live,watch,archive,sync]  全窓スクショを撮って終了
--demo=youtube:<ID>,twitch:<channel>              検証用スロットを投入
--audio-check      音声経路(capture→GainNode出力)の自動検証
--caption-selftest SAPI日本語→転写の検証
--caption-e2e      字幕フルチェーン(タップ→転写→表示)の検証
--live-caption-check 実配信窓での字幕表示とTwitch進行の確認
npm test           単体テスト(parse-source/clampRect/pcm/wav/watch-core/adblock)
```

# BlastEm-EXT

公式Web版BlastEm（https://www.retrodev.com/blastem/web/1.0.0/）　の拡張ポートにインターネットブリッジを接続したものです。

## オリジナルからの変更（最小拡張）

変更は同梱 `blastem-web-bridge.patch` のみです。

- `io.c` / `io.h`: IOデバイス `web_bridge`（表示名
  `Web Bridge (in-page)`）を追加。EXTポートの「None」をこれに
  置き換え、EXTシリアルレジスタ（TxData `$A1001B`、RxData
  `$A1001D`、S-Ctrl `$A1001F`）をページ内JavaScript
  （`bridge.js` = `md_pico_bridge.py` 相当）との64KBリングバッファに
  接続。実機の4800bpsペーシングと1バイト受信バッファの制約は
  エミュレータ内では再現せず、S-Ctrlは受信待ちでRRDYを返します。
  WebSocket・ATモデム・並列転送は使っていません。外部取得は
  ページ側の `fetch` とCORSプロキシで行います。
- `Makefile`: `web_bridge_rx_push` / `web_bridge_tx_pop` を
  `EXPORTED_FUNCTIONS` に追加。
- `default.cfg`: ポート1=ゲームパッド、ポート2=Saturnキーボード、
  EXT=`web_bridge`、メニュー=F10（EscはROM用）、リージョンJ。
- `bindings.c`（Webのみ）: Saturnキーボード捕捉を起動直後からONにし、
  右Ctrlを押さなくてもURL入力できます。右CtrlでOFFにすると方向キー+
  A/S/Dがパッド1に戻ります。捕捉中もF10はメニュー、EscはROM用です。
  メニュー表示中は捕捉を無視するのでメニュー操作は通常どおりです。
- `emscripten_pre.js`: 起動時に保存済み `blastem.cfg` を破棄し、
  上記の既定設定を常に使います（設定画面での変更は保存されません）。

ページ側はオリジナルの `index.html` 構成を基に、`bridge.js` /
`sjis.js` を追加しています。fix18/19では説明文・ROM選択UI・
ブリッジログ・CORSプロキシ欄・ライセンス注記を画面表示から外し
（プロキシ設定とログ要素は内部用に非表示で保持）、
エミュレータ画面と操作ボタンだけを表示します。
ROM埋め込み・自動起動強制・キャンバスCSS変更はしていません。

## ビルドについて（正直な注記）

公式手順どおり `-O2 -flto` でビルドを試みましたが、この環境
（メモリ6GB）ではLTOリンクがOOMで落ちたため、最終ビルドは
`make CC=emcc CPU=wasm NOLTO=1 blastem.html`（`-O2`、LTOなし）です。
DSL生成コアとメインループ駆動・ASYNCIFYなしは公式と同じで、
遅さの主因だった実行方式の差は解消しています。メモリの多い環境では
`NOLTO=1` を外せば公式と完全に同じ条件でビルドできます。

### ローカル実行（確実）

```
python serve.py 8000
-> http://localhost:8000/ を開く
```

`python -m http.server` では `/proxy` が無いためCORSで止まります。
serve.py は標準ライブラリのみ、127.0.0.1のみで待ち受け、
ページ配信と `/proxy`（サーバ側取得、スマホUA＋識別トークン）を
兼ねます。

### GitHub Pages

`/proxy` は404で自動的に読み飛ばされ、公開プロキシ経由に
なります。確実に使う場合は同梱 `cors-proxy-worker.js` を自分の
Cloudflare Workersに置き、そのURL
（`https://<worker>.workers.dev/?url={url}`）をページ下部の
プロキシ設定の先頭付近に入れてください。

## 静的ホームページへの掲載

最終的には静的ホームページ（GitHub Pages等）に置く前提です。
zipの中身をそのまま静的サイトのフォルダへ置くだけで公開
できます。サーバ側プログラム（serve.py）は不要で、相対パスで
動作するためサブフォルダ（`https://<user>.github.io/<repo>/`）
でも使えます。`.nojekyll` 同梱済みです。

- ページ取得は公開CORSプロキシ経由です。既定は
  corsproxy.site → codetabs → allorigins の順で、成功した
  プロキシは次回訪問時も優先されます。2026-12-28実測で
  corsproxy.site は mai.co.jp / www.baboo.net /
  abehiroshi.la.coocan.jp（証明書期限切れ）を取得できました。
  ただし公開プロキシは第三者サービスのため、停止・制限の
  可能性があります。確実にしたい場合は同梱
  `cors-proxy-worker.js` を自分のCloudflare Workersに置き、
  ページ下部のプロキシ欄の先頭にそのURL
  （`https://<worker>/?url={url}` 形式）を追加してください。
- ローカル確認用に serve.py も同梱していますが、公開には
  不要です（localhostでのみ `/proxy` が使われます）。


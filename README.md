# MDブラウザ Web版 fix19 — BlastEm 1.0.0系 + IO Port EXT ページ内ブリッジ

公式Web版BlastEm（https://www.retrodev.com/blastem/web/1.0.0/）と同じ
上流ソース（1.0.1-pre、v1.0.0の15リビジョン先）と、公式の
`build_upload_web_nightly` と同じビルド方式
（`make CC=emcc CPU=wasm m68k.c z80.c` →
`make CC=emcc CPU=wasm blastem.html`、DSL生成68K/Z80コア、
`emscripten_set_main_loop()` 駆動、ASYNCIFYなし）で作り直した版です。

旧fix1〜fix6はBlastEm 0.6.2 + Musashiインタプリタ + ASYNCIFYが土台で、
公式Web版より大幅に遅く、起動画面で止まることがありました。fix7で
その土台自体を公式1.0.0系へ置き換え、fix8ではキーボード入力を
起動直後から有効にしました。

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

## 使い方（GitHub Pages）

1. zipの中身をGitHub Pagesに置き直し、Ctrl+F5で強制再読み込み。
2. ページ上部のボタンで `md-browser-stage2-fix10.rom` を選んで
   「選んだROMで起動」（以前に保存したROMがあれば自動起動します）。
3. 成功条件: 起動ログに
   `IO port EXT connected to device 'Web Bridge (in-page)'`、
   画面右上に `LINK:EXT V16`。ページを開くと数秒で `DONE` バイト数が
   表示されます。
4. 操作: Saturnキーボード入力は起動直後からONです。画面をクリックして
   URL入力+Enter。カーソルはAlt+矢印、EscはURL欄クリア。右CtrlでOFFに
   すると方向キー+A/S/Dがパッド1（カーソル移動・A=クリック、B=戻る）に
   戻ります。
   設定画面はF10です。

## SSL証明書期限切れ（fix13、serve.pyのみ）

`https://abehiroshi.la.coocan.jp` はSSL証明書が期限切れのため、
serve.pyの取得が
`SSLCertVerificationError: certificate has expired` で失敗して
いました。serve.pyには証明書検証失敗時に検証なしで再試行する
処理がありましたが、`urllib` がその例外を `URLError` で包んで
投げるため、`ssl.SSLError` だけを捕捉していた従来コードでは
再試行に到達していませんでした。

fix13では `URLError` も捕捉し、証明書検証の失敗
（`CERTIFICATE_VERIFY_FAILED` / 期限切れ）の場合に限って、
`[proxy] TLS certificate verify failed (...); retrying WITHOUT
verification: <URL>` とログに出したうえで検証なしで再試行します。
DNS失敗など証明書以外のエラーでは再試行しません。検証は
certifi（あれば）→システムCAの順でまず試み、検証なしは
最後の手段です（Windows用 `md_pico_bridge.py` V5以降と同じ方針）。

ROM・ブリッジ（V15）・wasmはfix12とバイト同一です。ROMは
`md-browser-stage2-fix10.rom` のまま（バナー
`MD BROWSER STAGE2 FIX10`、右上 `LINK:EXT V16`）で、
選び直しは不要です。**serve.pyだけ再起動してください**
（`python serve.py 8000`）。GitHub Pagesでは `/proxy` が無いため、
証明書期限切れサイトは公開プロキシ側の検証で失敗する場合が
あります。

## リンククリックで画像が白黒になる問題＋abehiroshi（fix12、ROM stage2-fix10、ブリッジV15）

fix11でリンクをクリックすると、表示中の画像の色が抜けて白黒に
なりました。原因はROM側です。取得開始（`start_fetch()`）で
`img_cache_clear()` が既定パレット（pal1はグレーランプ）を即座に
CRAMへ戻していたため、取得中も表示され続ける旧ページの画像タイルが
グレーランプで描かれていました。fix12（ROM stage2-fix10）では
`img_cache_clear()` はCRAMに触れず、新ページの初回描画時に既定
パレットへ戻してから、そのページの画像パレットを上書きします。
旧ページは新ページに置き換わるまで色を保ちます。

`https://abehiroshi.la.coocan.jp` がタイムアウトした件は、実際の
取得先が `abehiroshi.coocan.jp`（`la.` なし）になっていたためです。
このホストは接続を受けてからタイムアウト／空応答になります
（実測確認）。実ホストは `abehiroshi.la.coocan.jp` で、ブリッジV15と
serve.py の両方で自動補正します。あわせて serve.py の取得失敗時に
`X-MD-Proxy`/`X-MD-Error` ヘッダを付けるようにしました。従来は
素の502だったため、ブリッジが「ローカルプロキシが無い」と誤判定し、
そのセッション中ずっと `/proxy` を使わなくなっていました。また
クライアントが先に切断した場合の `ConnectionAbortedError`
トレースバックも出なくなりました。

ROMは `md-browser-stage2-fix10.rom` を選び直してください
（バナー `MD BROWSER STAGE2 FIX10`、右上 `LINK:EXT V16`。
旧ROMの自動起動は解除されます）。serve.py も再起動してください。

## 画像の色数改善（fix11、ROM stage2-fix9、ブリッジV14）

fix10で mai.co.jp は表示できましたが、画像の画質・色数の少なさが
目立ちました。原因は、ページ内の全画像（タイトル・カレンダー写真・
Enterボタン・花の罫線・ロゴ）で15色（VDPパレット1本）を共有し、
しかもWebブリッジのパレット選択が単純な頻度順・ディザなしだった
ことです（Pythonブリッジは中央値分割＋Floyd-Steinbergでした）。

fix11では4本のパレット全部を使います。

- 使用可能色は最大51色（pal0 idx6-15、pal1 idx1-15、pal2/3 idx3-15）。
  文字・見出し・リンク用の予約色は保持し、画像ピクセルからも使えます。
- 8x8タイルごとに最適なパレットを選びます。パレット自体は
  タイル群のk-meansで求め、メガドライブのDACレベル
  （0,49,87,119,146,174,206,255）へ丸めます。
- ピクセル変換は蛇行Floyd-Steinberg（強さ0.5）。縦横比も保持します
  （従来はタイル倍数へ引き伸ばしていました）。
- 新レコード `0x07 w h palettes[128] tilepal[w*h] tiles 0x06`。
  ROM stage2-fix9 が必要です（バナー `MD BROWSER STAGE2 FIX9`、
  右上 `LINK:EXT V16`）。旧ROMの自動起動は解除されるので、
  ボタンで fix9 ROM を選び直してください。
- 旧 `0x05` レコード（PythonブリッジV12、about:home）はROM側で
  引き続き表示でき、その際は既定パレットへ戻します。実機＋
  Pythonブリッジ側の多パレット化は未実施です。

実画像（mai.co.jpの5点）での検証: 使用色43色、全体の二乗誤差は
旧方式の約半分。カレンダーの空・シャツの青、Enterボタンの青文字、
花のピンク、ロゴの黒が再現できるようになりました。
実ブラウザでの表示は未確認です。確認は mai.co.jp の画面写真
（または `DONE` バイト数、約21.9KB前後）をお願いします。

## 転送完了しない問題の修正（fix10、ROM stage2-fix8）

fix9で `python serve.py 8000` 経由の mai.co.jp は、ページと画像5点の
取得までは進みましたが新しいページが表示されませんでした。原因は、
ブリッジがページ＋全画像の取得・変換が終わるまで HDR を送らず
（そのログでは約9秒）、ROMが6秒で GET 再試行（ブリッジ側は重複として
無視）、18秒で諦めて以後 HDR/チャンクを無視していたことです。
fix10では次を直しました。

- ブリッジ: 取得・変換中は2秒ごとに `WAIT` を送り、ROMの待ちタイマを
  リセット（画面は `FETCHING... BRIDGE WORKING`）。画像は並列取得。
  HDR は ACK されるまで再送します。
- ROM stage2-fix8: 遅れて届いた HDR でも取得を復活させ、重複 HDR には
  再度 ACK。HDR 待ちは15秒×3回に延長。バナーは
  `MD BROWSER STAGE2 FIX8` です。**ROMを fix8 に替えてください**
  （保存済み旧ROMが自動起動する場合は、ボタンで fix8 を選び直す）。

## CORSについて（fix9）

ページ内 `fetch` はCORS制限を受けます。mai.co.jp等は
`Access-Control-Allow-Origin` を返さないため直接は読めず、
公開プロキシも2026-12-28確認時点で allorigins=タイムアウト、
codetabs=521、corsproxy.io/cors.lol=401 と軒並み不調でした
（corsproxy.site のみ mai.co.jp / baboo.net / example.com で
応答を確認）。そこで取得順を次にしました。

1. 直接取得（CORS許可サイトのみ。失敗したホストは以後省略）
2. 同一オリジン `/proxy?url={url}`（下記 serve.py）
3. 公開プロキシ（corsproxy.site → codetabs → allorigins）。
   401/403/429/5xxや空応答はプロキシ側の失敗として次へ進みます。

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

## 静的ホームページへの掲載（fix14）

最終的には静的ホームページ（GitHub Pages等）に置く前提です。
zipの中身をそのまま静的サイトのフォルダへ置くだけで公開
できます。サーバ側プログラム（serve.py）は不要で、相対パスで
動作するためサブフォルダ（`https://<user>.github.io/<repo>/`）
でも使えます。`.nojekyll` 同梱済みです。

- ページを開くと同梱ROM `md-browser-stage2-fix10.rom` が
  自動で起動します（ファイル選択不要。メニューを出したい
  場合はURL末尾に `?menu=1`）。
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

## Frame（frameset）対応（fix15、ブリッジV16）

`abehiroshi.la.coocan.jp` は frameset（左 `menu.htm`、右
`top.htm`）で、`<noframes>` の中身が `<body></body>` だけのため、
従来はタイトルとその文字列だけが表示されていました
（`DONE 40B`）。

fix15（ブリッジV16）では、framesetを検出したら各フレームの
文書を取得し、`Frame [left]: menu.htm` のような見出しの下に
文書順に縦に並べて表示します（38桁表示では左右並置ができない
ため）。フレーム内のリンク・画像も通常どおり使えます。
入れ子framesetは深さ3まで、合計8フレームまで展開し、取得に
失敗したフレームはクリックできるリンクとして残します。

ROM（stage2-fix10）・wasm（BlastEm本体）はfix14とバイト同一で、
変わるのは `bridge.js`（V16）とページ表記だけです。静的サイトへ
置き直してCtrl+F5で再読み込みし、右上 `LINK:EXT V16` を
確認してください。abehiroshiは画像込みで数KBの `DONE` になり、
メニュー（トップ／映画出演…）と本文（阿部 寛のホームページ…）
が続けて表示されるはずです。

## GitHubの25MB制限対応（fix16）

`blastem.wasm` は30,888,410バイト（約29.4MiB）あり、GitHubの
Web画面からのアップロード上限25MBを超えて
「Yowza, that's a big file. Try again with a file smaller
than 25MB.」となります。

fix16では wasm を gzip圧縮した `blastem.wasm.gz`
（2,442,904バイト、約2.4MB）として同梱し、`index.html` が
`DecompressionStream('gzip')` で展開してから
`WebAssembly.instantiate` します。展開後の wasm は従来と
バイト同一です（SHA-256
`2f13e8a9d42f9f6df5fde6c0abd97284c1723437390d23661e88a035b3390859`）。
静的ホストが `.gz` を自動展開して返す場合
（Content-Encoding: gzip）も、マジックバイト判定で
そのまま使えます。対応ブラウザは現行の
Chrome / Edge / Firefox / Safari（DecompressionStream対応版）です。

これで同梱ファイルはすべて25MB未満になりました。
GitHubのWeb画面（Add file → Upload files）で zip の中身を
そのまま全部アップロードできます。`.nojekyll` は隠しファイルで
アップロード対象から漏れることがあるため、漏れた場合は
Add file → Create new file で `.nojekyll` という名前の
空ファイルを作ってください（無くても大抵は動きますが、
Jekyll処理を避けるため推奨）。

ROM（stage2-fix10）・ブリッジ（V16）・wasmの中身はfix15と
同一で、変わるのは wasm の同梱形式とページ表記だけです。
静的サイトへ置き直してCtrl+F5で再読み込みし、自動起動と
右上 `LINK:EXT V16` を確認してください。


## GitHub Pagesのプロキシtimeout対策（fix17、ブリッジV17）

GitHub Pages公開時、`mai.co.jp` が
`proxy https://corsproxy.site/: timeout` で表示できない
報告（2026-12-28）への対策です。公開プロキシ自体は
同日実測で応答していましたが（mai/baboo/abehiroshi・
画像とも1〜3秒）、1件ずつ順番に8秒待つ方式では
1件の詰まりで全体が失敗表示になっていました。

fix17では取得を並行化しました。

- 直接取得＋先頭2件の公開プロキシ
  （`corsproxy.site` / 新規追加 `corsproxy.link`）を
  同時に試し、最初に成功した応答を使います
  （負けた側は中断）。
- 全滅したら残りのプロキシ（codetabs / allorigins）、
  それでも駄目なら先頭2件をもう一度試します。
- 公開プロキシの待ち時間を8秒から12秒へ延長。
- ローカルの `serve.py` 経由（localhost）では従来どおり
  ローカルプロキシを優先します。

ROM（stage2-fix10）・wasmはfix16と同一で、変わるのは
`bridge.js`（V17）とページ表記だけです。GitHub Pagesへ
置き直してCtrl+F5で再読み込みし、右上
`LINK:EXT V17` を確認してください。公開プロキシは
第三者サービスで停止・制限の可能性があるため、確実に
したい場合は同梱 `cors-proxy-worker.js` を自分の
Cloudflare Workersに置き、そのURLをプロキシ欄の先頭に
追加してください。


## ページの説明文を削除（fix18）

公開ページの上部に表示されていた説明文
（「BlastEm 1.0.0 Web + MDブラウザ (fix16)」以下の、
ROMの読み込み方法・save.sram・キーボード割当などの案内）と、
下部の版ごとの追加説明（fix11〜fix17の注記）を
`index.html` から削除しました。ROM選択・save.sram選択の
UIもあわせて外しています（同梱ROM
`md-browser-stage2-fix10.rom` が自動で起動するため不要です。
メニューを出したい場合はURL末尾に `?menu=1`）。

残しているのはエミュレータ画面、CORSプロキシ欄、
「画像を表示」チェック、ブリッジログ、および末尾の
ライセンス表記だけです。

ROM（stage2-fix10）・ブリッジ（V17）・wasmはfix17と
同一で、変わるのは `index.html`（キャッシュ回避のため
`?v=fix18`）とこのREADMEだけです。GitHub Pagesへは
`index.html` の上書きだけで反映できます。Ctrl+F5で
再読み込みし、説明文が消えて自動起動することと、
右上 `LINK:EXT V17` を確認してください。

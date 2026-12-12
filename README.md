# pdf-editor

![pdf-editorの画面：左にページ一覧、右にPDFのプレビュー](pdf-editor-screenshot.png)

ブラウザーでPDFのページを並べ替え・回転・削除し、注釈を追加するツールです。PDF・JPEG・PNGを読み込めます。ファイルの処理はブラウザー内で行います。アプリのバージョンは右上の設定メニューで確認できます。

## 使い方

配布ファイルの `pdf-editor.html` をブラウザーで開きます。単一HTMLなので、オフラインでも使えます。静的サイトとして置く場合は、`dist/pdf-editor.html` または `src/` フォルダーの中身一式を公開してください。

左のページ一覧にファイルをドロップするとページを追加します。書き込みツールを開き、右の用紙にPNG・JPEGを1枚ドロップすると、画像スタンプを配置します。スタンプは画像のDPI（未指定なら96 DPI）から求めた寸法で配置し、用紙より大きい場合は収まる寸法に縮めます。

ダウンロード形式はPDF、JPEG、PNGから選べます。JPEGとPNGは指定した解像度でページを白背景に描画し、ページ別の画像をZIPにまとめます。JPEGは画質を0〜100%で指定でき、PNGは描画した画素を可逆圧縮で保存します。

書き出し中は進捗欄の「中断」で処理を取り消せます。処理中のページやPDFの生成が終わるまで中断に時間がかかる場合があります。途中のファイルはダウンロードされません。

画像の書き出しは300 DPIで32ページ相当（600 DPIで8ページ、150 DPIで128ページ）、ページ別PDFは100ページから負荷の目安を表示します。実際のメモリ使用量は用紙サイズや内容、ブラウザーで変わります。ZIPは4 GiB未満、65,534ファイルまでに分けてください。

出力PDFの備考には手入力した内容だけを記録します。元ファイルの備考やファイル名は自動で追加しません。タイトル・件名・キーワードの初期値は、出力対象のうち最初に読み込んだ原稿から取得します。

PDFを結合する場合、文書全体の出力ICCは、出力の先頭ページの元PDFから引き継ぎます。保存時にスクリプトや外部動作は除き、読み上げ用のタグは引き継ぎません。同名フォーム欄の衝突は通知しますが、フォームの定義は修正しません。

## 開発・配布

Node.js 24とnpmを使います。版番号の参照元は `package.json` の `version` です。更新時は `npm version <新しい版番号> --no-git-tag-version` でロックファイルも同期し、`npm run package` で設定メニューの表示と配布ファイルを更新します。

```sh
npm ci
npm run build
npm test
```

- `src/`：静的公開できるアプリのソース
- `dist/pdf-editor.html`：ビルドで生成する単一HTML
- `npm test`：ビルド結果の照合、操作ロジック、PDF構造、代表PDFの保存前後の描画を検査
- `npm run package`：`build-output/` に `pdf-editor-source.zip` と `pdf-editor.html` を作成

実ブラウザーでの検査は `npx playwright install chromium` の後に `npm run test:browser` を実行します。テストはPDF.jsでの保存前後を比較します。別の描画エンジンや印刷機器での一致を保証する検査ではありません。

Dockerを使う場合は `docker build -t pdf-editor .`、`docker run --rm pdf-editor` でNodeのテストを実行できます。アプリを使うためのコンテナは不要です。

同梱ライブラリとフォントのライセンスは [src/vendor/LICENSES.txt](src/vendor/LICENSES.txt) と [tests/fixtures/licenses/](tests/fixtures/licenses/) を参照してください。

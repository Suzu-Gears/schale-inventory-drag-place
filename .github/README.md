# 在庫管理計算機 ドラッグ配置版

**公開ページ: https://suzu-gears.github.io/schale-inventory-drag-place/**

[在庫管理計算機](https://schale-inventory-management.terry-u16.net/)
（[terry-u16/schale-inventory-management](https://github.com/terry-u16/schale-inventory-management)）の
**非公式の別UI** です。トレイから盤面へドラッグして備品を置けるようにしています。

確率計算（Rust → wasm のソルバー）と周回ごとの備品データは本家のものをそのまま使い、
画面だけを差し替えています。本家のファイルは一切変更していません。
このフォークで追加したのは次のファイルだけです。

- `drag-place/` … ドラッグ配置版の画面
- `.github/workflows/drag-place-pages.yml` … ビルドと GitHub Pages への公開
- `drag-place/watcher/` … 本家の更新を見張って取り込む Cloudflare Worker
- `.github/README.md` … この説明

本家の説明は [README.md](../README.md) を見てください。

## 本家との違い

- **配置:** トレイの備品を盤面へドラッグする（本家はボタンを押してからマスを選ぶ）
- **置いた後:** 盤面上でドラッグして移動、タップで回転、盤面の外へ出すと外す（本家は一覧のボタンで回転・削除）
- 置けない向きはトレイでグレーアウト。置いたことで開いた扱いになったマスは、備品を動かすと閉じた状態に戻る
- **確定オープン:** 空振りの数（使える回数）と使った回数を記録し、使いどきになったら知らせる
- **元に戻す・やり直し**
- **PC のキーボード操作:** 配置・移動・回転・外す、カーソルでマスを開ける、ドラッグ中のキーヒント

操作の詳細は公開ページ下部の「使い方」を見てください。

## 本家の更新の取り込み

周回ごとの備品データとソルバー（wasm）は、ビルド時に本家から取り込みます。
ページを開いたときに本家や GitHub へ問い合わせることはありません。
ページ下部に、どのコミットのデータか（コミットと更新時刻）を表示します。

- 備品データ: `src/components/MainArea.tsx`（備品のサイズ・個数）と `public/locales/ja/ControlPane.json`（プリセット名）から読み取ります
- ソルバー: 本家の `wasm/` から、本家と同じ手順（`.github/actions/build-wasm`）で作ります

本家の更新は次の流れで自動で反映されます（本家の更新から 20 分ほど）。

1. Cloudflare Workers の見張り（`drag-place/watcher/`）が 15 分ごとに GitHub の「Sync fork」と同じ API を呼び、
   本家に新しいコミットがあればこのフォークの main に取り込む
2. 取り込んだ push で GitHub Actions がビルドし、GitHub Pages に公開する

GitHub Actions の定期実行は、60 日間コミットが無いと自動で止まるので使っていません。
見張りが止まっているときは、Actions の「Run workflow」で手動実行すると、本家を取り込んでからビルドします。

### 見張りの設置

1. GitHub で fine-grained トークンを作る（Settings → Developer settings → Personal access tokens → Fine-grained tokens）
   - Repository access: このフォークだけ
   - Permissions: **Contents** と **Workflows** を Read and write（本家がワークフローのファイルを変えた回も取り込むため）
2. Cloudflare にデプロイし、トークンをシークレットとして登録する

```sh
cd drag-place/watcher
npx wrangler login
npx wrangler deploy
npx wrangler secret put GITHUB_TOKEN   # 1. のトークンを貼り付ける
```

動作は Cloudflare のダッシュボードの Workers → schale-drag-place-watcher → Logs で確認できます。

## ローカル実行

Node.js 22、Rust、wasm-pack 0.13 が必要です。

```sh
cd drag-place
npm run wasm   # 本家の wasm/ をビルドして public/wasm に出力
npm install
npm run dev
```

## 確定オープンのシミュレーター

`drag-place/sim/` は、確定オープンをいつ使うのが得かを調べたシミュレーターです（本家のソルバーを利用）。

```sh
cargo run --release --manifest-path drag-place/sim/Cargo.toml
```

## ライセンス

MIT License。`drag-place/` は [drag-place/LICENSE](../drag-place/LICENSE)（本家の著作権表示を含む）、
それ以外は本家の [LICENSE](../LICENSE) に従います。

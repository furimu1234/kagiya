# kagiya（鍵屋）

sops暗号化envの編集とSSH鍵管理のための、手元で動くGUIアプリです。

鍵のことは鍵屋へ。コマンドを覚えなくても、暗号化された環境変数の編集からPR作成、SSH鍵の生成・GitHub登録・サーバーへの配布までを画面で回せます。

## できること

### env編集

- sopsで暗号化されたdotenvファイル（例: `secrets/app.sops.env`）を、age鍵で復号して編集
- 値はマスク表示（表示切替あり）、変更した変数は色で分かる
- 保存すると再暗号化（変更した変数だけ `sops set`、削除がある場合は全体を再暗号化）
- ブランチ作成→コミット→push→PR作成までワンクリック
- mainの最新デプロイ（GitHub Actions）の状態確認

### SSH鍵

- 手元のSSHフォルダの鍵一覧（フィンガープリント・コメント表示）
- ed25519鍵の生成
- GitHubへの公開鍵登録・削除
- 各サーバーの `authorized_keys` への配布・削除・一覧取得

## 使い方

1. [Releases](https://github.com/furimu1234/kagiya/releases) からインストーラーをダウンロードして実行
2. 設定タブで、リポジトリの場所・age鍵ファイル・SSHフォルダを指定
3. GitHubトークン（権限: `repo`、`admin:public_key`）を保存（OSの資格情報ストアに入ります）
4. env編集タブで「envを読み込む」

新しいバージョンが出ると、アプリが自動で検知して更新を案内します（署名検証付き）。

## 必要なもの

- Windows 10/11（WebView2ランタイムはインストーラーが自動で入れます）
- git（PR作成時のコミット・pushに使います）
- SSHクライアント（Windows標準のOpenSSHで可）
- age鍵（sopsの復号用。`~/.config/sops/age/keys.txt`）

### WSLで開発している場合

リポジトリやage鍵がWSLの中にある場合は、設定タブの「WSLから自動検出」で候補を埋められます（初回起動時にも自動で探します）。リポジトリの場所が `\\wsl.localhost\<ディストリビューション名>\...` の形なら、gitとsshはWSL側のものを使うので、Windows側にgitが無くても、WSLの `~/.ssh/config`（Host名での接続）や鍵がそのまま使えます。サーバーのユーザーを空欄にすると、ホスト欄はssh configの名前として扱われます。

PR作成は、利用中のブランチや作業ツリーには触れず、origin/mainから作った一時worktreeでコミットします。

## セキュリティ

- 復号はすべて手元のPCで行います。age鍵や秘密の値が外部へ送られることはありません
- GitHubトークンはOSの資格情報ストア（Windows資格情報マネージャー）に保存します
- アップデートは署名検証付きで、改ざんされた更新は適用されません
- sops本体はアプリに同梱されています

## 開発

```bash
npm ci
npm run tauri dev
```

リリースは `v*` タグのpushでGitHub ActionsがWindowsインストーラーをビルドし、Releasesへ出します。

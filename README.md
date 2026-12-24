# kagiya（鍵屋）

sops暗号化envの編集、SSH鍵管理、vaultへのログイン項目登録のための、手元で動くGUIアプリです。

鍵のことは鍵屋へ。コマンドを覚えなくても、暗号化された環境変数の編集からPR作成、SSH鍵の生成・GitHub登録・サーバーへの配布、パスワード保管庫への登録までを画面で回せます。

## できること

### env編集

- sopsで暗号化されたdotenvファイル（例: `secrets/app.sops.env`）を、age鍵で復号して編集
- 暗号化envファイルは絶対パスで複数登録でき、env編集タブの一覧から選択・追加・登録解除できる（ファイルごとの編集状態は保持される）
- 値はマスク表示（表示切替あり）、変更した変数は色で分かる
- 保存すると再暗号化（変更した変数だけ `sops set`、削除がある場合は全体を再暗号化）
- ファイルがgitリポジトリの中にある場合は、所属リポジトリを自動判定して、ブランチ作成→コミット→push→PR作成までワンクリック（利用中のブランチには触れない一時worktree方式）。リポジトリ外のファイルは編集と保存のみ
- mainの最新デプロイ（GitHub Actions）の状態確認

### パスワード（vault連携）

- Vaultwarden / Bitwarden互換サーバーへ、Webサイトのログイン項目（名前・URL・ユーザー名・パスワード・メモ）を登録
- 登録した項目はBitwardenブラウザ拡張で自動入力できる（login型・URIs付きで登録）
- パスワード生成ボタン、同名・同サイトの既存項目がある場合の重複警告つき
- 接続は同梱のBitwarden CLI（bw）経由。個人APIキーでログインし、マスターパスワードでunlockしてsyncする。マスターパスワードは保存されず、セッションはメモリ上のみ
- 保存済みの接続先確認: 呼び出し用パスワード（Argon2idハッシュのみ保存）を登録すると、そのパスワードを入力したときだけ保存済みのclient_id／client_secretを表示・コピーできる。表示は5分で自動的に伏せ字へ戻る
- SSHトンネル自動接続: 設定タブで有効にすると、kagiyaを開いている間だけSSHトンネル（LocalForward）を自動で張り、閉じると切る。vaultへ直接届かずSSH経由で届く環境向け。接続先にはssh configのHost名も使え、切断時は自動で再接続を試みる。既に手動トンネル等で接続できる場合はそのまま使う

### アップデート

- 起動時に新しいバージョンを自動で確認し、ヘッダーで案内
- 設定タブの「アップデートを確認」から手動確認も可能
- ダウンロード進捗を表示しながら更新し、完了後に自動で再起動（署名検証付き）

### SSH鍵

- 手元のSSHフォルダの鍵一覧（フィンガープリント・コメント表示）
- ed25519鍵の生成
- GitHubへの公開鍵登録・削除
- 各サーバーの `authorized_keys` への配布・削除・一覧取得

## 使い方

1. [Releases](https://github.com/furimu1234/kagiya/releases) からインストーラーをダウンロードして実行
2. env編集タブで暗号化envファイルを追加（ファイル選択・フォルダ検索・パス入力・WSL自動検出）。設定タブでage鍵ファイルとSSHフォルダを指定
3. GitHubトークン（権限: `repo`、`admin:public_key`）を保存（OSの資格情報ストアに入ります）
4. env編集タブでファイルを選んで「envを読み込む」
5. vaultを使う場合は、設定タブでvaultのURL（例: `https://vault.example.com`）と個人APIキーを登録し、パスワードタブで接続テスト。vaultへSSHトンネル経由で届く環境では、設定タブの「SSHトンネル」で接続先（例: `server.example.com`、またはssh configのHost名）とポート（ローカル443→転送先8443等）を入れて有効化すると、kagiya起動中は自動で接続します

新しいバージョンが出ると、アプリが自動で検知して更新を案内します（署名検証付き）。

## 必要なもの

- Windows 10/11（WebView2ランタイムはインストーラーが自動で入れます）
- git（PR作成時のコミット・pushに使います）
- SSHクライアント（Windows標準のOpenSSHで可）
- age鍵（sopsの復号用。`~/.config/sops/age/keys.txt`）

### WSLで開発している場合

envファイルやage鍵がWSLの中にある場合は、env編集タブ・設定タブの「WSLから自動検出」で候補を埋められます（初回起動時にも自動で探します）。envファイルのパスが `\\wsl.localhost\<ディストリビューション名>\...` の形なら、gitとsshはWSL側のものを使うので、Windows側にgitが無くても、WSLの `~/.ssh/config`（Host名での接続）や鍵がそのまま使えます。サーバーのユーザーを空欄にすると、ホスト欄はssh configの名前として扱われます。

PR作成は、利用中のブランチや作業ツリーには触れず、origin/mainから作った一時worktreeでコミットします。

## セキュリティ

- 復号はすべて手元のPCで行います。age鍵や秘密の値が外部へ送られることはありません
- GitHubトークンとvaultの個人APIキーはOSの資格情報ストア（Windows資格情報マネージャー）に保存します。設定ファイルに平文では書きません
- vaultのマスターパスワードは保存しません。unlock後のセッショントークンはメモリ上のみで保持します
- アップデートは署名検証付きで、改ざんされた更新は適用されません
- sops本体とBitwarden CLI（bw）はアプリに同梱されています

## 同梱ソフトウェア

- [sops](https://github.com/getsops/sops)（Mozilla Public License 2.0）
- [Bitwarden CLI](https://github.com/bitwarden/clients) OSS版（GPL-3.0）。vault連携（ログイン・unlock・sync・項目登録）に使います

## 開発

```bash
npm ci
npm run tauri dev
```

リリースは `v*` タグのpushでGitHub ActionsがWindowsインストーラーをビルドし、Releasesへ出します。

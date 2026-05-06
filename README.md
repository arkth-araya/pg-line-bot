# プレミアガーデン LINE bot (POC)

LINEグループに参加して、投稿された画像+文章をまとめて Claude (Vision) に渡し、生花アレンジメントの確認コメントを返す bot。

## 動作概要

- LINEグループ内のメッセージ(テキスト・画像)をバッファに溜める
- **30秒静かになったら** バッファ全体を Claude に渡す
- 画像が1枚以上含まれていた時だけ反応する
- 直近メッセージの reply token で返信(無料・無制限)

## 必要なもの

- Node.js 20+
- LINE Developers アカウント (Messaging API チャネル)
- Anthropic API キー
- ngrok アカウント (無料・静的ドメイン1個)

## セットアップ手順

### 1. 依存をインストール

```bash
npm install
```

### 2. `.env` を作成

```bash
cp .env.example .env
```

`.env` を開いて以下を埋める:

- `LINE_CHANNEL_ACCESS_TOKEN` … LINE Developers Console → Messaging API 設定 → 「チャネルアクセストークン (長期)」を発行
- `LINE_CHANNEL_SECRET` … 同 Console → チャネル基本設定 → 「チャネルシークレット」
- `ANTHROPIC_API_KEY` … <https://console.anthropic.com/> で発行

### 3. LINE 公式アカウント + Messaging API の作成

> 2024年以降、Messaging API チャネルは Developers Console から直接は作れない。LINE 公式アカウントを作ってから Messaging API を有効化する流れに変わっている。

#### 3-1. LINE公式アカウントを作る

1. [LINE Developers Console](https://developers.line.biz/console/) を開く
2. 「**LINE公式アカウントを作成する**」をクリック
3. 飛ばされた [LINE Official Account Manager](https://manager.line.biz/) でアカウント名・業種などを入力して作成

#### 3-2. Messaging API を有効化

1. Official Account Manager で作ったアカウントを開く
2. 右上「**設定**」→ 左メニュー「**Messaging API**」
3. 「**Messaging APIを利用する**」→ プロバイダー選択(なければ新規作成)→ 有効化

#### 3-3. トークンを取得

LINE Developers Console に戻ると Messaging API チャネルができている:

- **チャネル基本設定** タブ → `Channel Secret`
- **Messaging API設定** タブ → 「チャネルアクセストークン(長期)」を発行

これらを `.env` に貼る。

#### 3-4. 応答設定の切替

| 設定場所 | 項目 | 設定 |
|---|---|---|
| LINE Developers Console (Messaging API設定) | Webhook URL | `https://<ngrokの静的ドメイン>/webhook` |
| LINE Developers Console (Messaging API設定) | Webhookの利用 | **オン** |
| LINE Official Account Manager (応答設定) | 応答メッセージ | **オフ**(自動応答が干渉するため) |
| LINE Official Account Manager (応答設定) | Webhook | **オン** |
| LINE Official Account Manager (応答設定) | あいさつメッセージ | オフ(任意) |
| LINE Official Account Manager (応答設定) | グループ・複数人トーク参加 | **許可する** |

### 4. ngrok を準備

ngrok アカウントを作って authtoken を設定:

```bash
brew install ngrok           # 未インストールなら
ngrok config add-authtoken <YOUR_TOKEN>
```

ダッシュボードで「Static Domain」を1つ作成(無料枠で1個)。
例: `gentle-cat-1234.ngrok-free.app`

### 5. 起動

ターミナル2枚で:

```bash
# 1枚目: bot サーバー
npm run dev
```

```bash
# 2枚目: ngrok トンネル
ngrok http --domain=gentle-cat-1234.ngrok-free.app 3000
```

LINE Console の Webhook URL に
`https://gentle-cat-1234.ngrok-free.app/webhook` を登録 → 「検証」ボタンで成功を確認。

### 6. bot をグループに招待

1. LINE アプリで bot を友だち追加(QRコードは LINE Developers Console にある)
2. 任意のグループを作って bot を招待
3. グループで画像を投稿 → 30秒待つ → bot がコメントを返す

## 動作確認のコツ

- bot サーバー側のターミナルに `[buffer]` `[flush]` ログが出るので進行を追える
- 30秒は新しいメッセージが来るたびにリセットされる(=会話中は待ち続ける)
- 画像が無いと反応しない(POC仕様)

## 既知の制約

- メモリ上のバッファなのでサーバー再起動で消える(POCとしては許容)
- Reply token は約60秒で失効。30秒静寂 + 数秒の処理時間 = 余裕あり
- 画像の base64 化が大きいと CPU/メモリを使う(数MBまでなら問題なし)
- Claude のモデルは `claude-sonnet-4-5`(コストと品質のバランス)

## 次のステップ案

- B案: デザインレビュー専門化(プロンプトを評価軸でガチガチに)
- C案: 注文書テキストと写真を明示的に紐付けて照合
- 本番化: Cloudflare Workers / Render などにデプロイ

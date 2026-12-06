# discord-voice-neiro

Discord のボイスチャンネル（VC）に入って、人の声を聞き取り、AI が考えた返事を音声で返すボットです。

## できること

- 指定したユーザーが VC に入ると、ボットも同じチャンネルへ自動で入室します（入室時に短い挨拶 wav を再生）。
- そのユーザーの発話だけを録音し、無音区切りで 1 発話ごとに切り出します。
- 録音を外部の音声ブリッジ（後述）へ送って文字起こし（ASR）し、結果をテキストチャンネルへ投稿します。
- 文字起こしはブリッジ側にも直接渡され、AI 側の応答生成フックを起こします。
- AI が生成した返事の音声ファイルがキュー（`say-queue/`）に置かれると、ボットが順番に再生します。
- 発話直後には短い相槌音声（`fillers/`）をランダム再生できます（クールダウン付き）。

## 仕組み（アーキテクチャ）

```
Discord VC
  │  Opus 音声（対象ユーザーのみ購読）
  ▼
bot.js ── ffmpeg で 16kHz mono WAV 化 ──► 録音ファイル
  │                                          │
  │ POST /speech/asr  (wav を base64 で送信)  │
  ▼                                          │
外部スピーチブリッジ（ローカル HTTP サービス）
  │  文字起こし結果 { text }
  ▼
bot.js ── テキストチャンネルへ投稿（記録）
       └─ POST /voice/transcript ─► ブリッジ側の AI 応答フロー
                                          │ 返事の音声 wav を生成
                                          ▼
                                   say-queue/ に配置
                                          │
bot.js が 2 秒間隔でキューを監視 ──────────┘
  ▼
VC で音声再生
```

- ボット本体は「耳と口」だけを担当し、音声認識・音声合成・返事の生成は外部サービス側に寄せています。
- ブリッジへのリクエストには共有シークレットを `X-Bridge-Key` ヘッダーで付けます。

## 必要な環境

- OS: Windows（開発・常駐環境。Node.js が動けば他 OS でも動く見込みですが未検証）
- Node.js: 18 以上を想定
- npm パッケージ: `discord.js`, `@discordjs/voice`, `@discordjs/opus`, `ffmpeg-static`, `@snazzah/davey`, `prism-media`
- 外部依存（このリポジトリには含まれません）:
  - **ローカルスピーチブリッジ**: ASR / TTS を HTTP で提供する自前サービス。最低限、次のエンドポイントが必要です。
    - `POST /speech/asr` — `{ wav_b64 }` を受け取り `{ text }` を返す
    - `POST /voice/transcript` — `{ text }` を受け取り、AI 応答と TTS 音声生成を駆動する
    - 生成された返事の音声 wav を、本ボットの `say-queue/` フォルダへ配置する仕組み
  - **AI 応答生成側**: 文字起こしを受けて返事を作るエージェント／フック（ブリッジ側の責務）

## セットアップ

1. 依存パッケージを入れます。

   ```powershell
   npm init -y
   npm install discord.js @discordjs/voice @snazzah/davey prism-media @discordjs/opus ffmpeg-static
   ```

2. `.env.example` を `.env` にコピーし、自分の値を入れます。

   - `DISCORD_TOKEN` — Discord Developer Portal で作ったボットのトークン
   - `BRIDGE_KEY` — ブリッジと共有するシークレット
   - `GUILD_ID` / `USER_ID` / `VOICE_TEXT_CHANNEL_ID` — 自分のサーバー・対象ユーザー・記録用テキストチャンネルの ID

3. ブリッジ（ASR/TTS サービス）を先に起動してから、ボットを起動します。

   ```bash
   node bot.js
   ```

## 音声アセット

- `greetings/` — 入室時の挨拶 wav（複数置くとランダム再生、無ければ `greeting.wav`）
- `fillers/` — 相槌 wav（ランダム再生）
- `say-queue/` — 返事音声の受け渡しキュー（再生後に削除されます）

これらの音声ファイルはリポジトリに含めません（`.gitignore` 済み）。自分の声・音声で用意してください。

## 注意

- 録音した発話は作業フォルダに wav として残り、文字起こしは `transcripts.jsonl` に追記されます。どちらも個人情報を含みうるので、公開・共有しないでください（`.gitignore` 済み）。
- ボットは対象ユーザー 1 人の声だけを処理する前提の個人用実装です。

## ライセンス

MIT License（`LICENSE` を参照）

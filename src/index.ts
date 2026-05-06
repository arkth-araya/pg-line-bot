import 'dotenv/config';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import {
  messagingApi,
  validateSignature,
  type WebhookEvent,
} from '@line/bot-sdk';
import Anthropic from '@anthropic-ai/sdk';

// ---- 環境変数 ----
const channelAccessToken = requireEnv('LINE_CHANNEL_ACCESS_TOKEN');
const channelSecret = requireEnv('LINE_CHANNEL_SECRET');
const anthropicApiKey = requireEnv('ANTHROPIC_API_KEY');
const port = parseInt(process.env.PORT ?? '3000', 10);
const debounceMs =
  parseInt(process.env.DEBOUNCE_SECONDS ?? '30', 10) * 1000;

const RECOVERY_FILE = path.join(process.cwd(), 'data', 'recoveries.jsonl');

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) {
    console.error(`環境変数 ${name} が設定されていません。.env を確認してください。`);
    process.exit(1);
  }
  return v;
}

// ---- クライアント ----
const lineClient = new messagingApi.MessagingApiClient({ channelAccessToken });
const lineBlobClient = new messagingApi.MessagingApiBlobClient({
  channelAccessToken,
});
const anthropic = new Anthropic({ apiKey: anthropicApiKey });

// ---- 型 ----
type BufferedMessage = {
  userId?: string;
  text?: string;
  imageBase64?: string;
  imageMediaType?: 'image/jpeg' | 'image/png';
  replyToken: string;
  timestamp: number;
};

type GroupBuffer = {
  messages: BufferedMessage[];
  timer: NodeJS.Timeout | null;
};

type StandRecovery = {
  recovery_type: string; // 通常は「スタンド」、特殊系のみ別の語(例:「アーチ」「装花」など)
  date: string | null;
  location: string | null;
  stand_size: string | null;
  stand_count: number | null;
  time_window: string | null;
  is_absolute: boolean;
  notes: string;
};

type ClaudeReply = {
  mode: 'A' | 'B' | 'C' | 'D' | 'silent';
  should_reply: boolean;
  reply_text: string;
  stand_recoveries: StandRecovery[];
};

const groupBuffers = new Map<string, GroupBuffer>();

// ---- Hono アプリ ----
const app = new Hono();

app.get('/', (c) => c.text('Premier Garden LINE bot is running.'));

app.post('/webhook', async (c) => {
  const signature = c.req.header('x-line-signature') ?? '';
  const body = await c.req.text();

  if (!validateSignature(body, channelSecret, signature)) {
    console.warn('署名検証に失敗しました');
    return c.text('Invalid signature', 401);
  }

  const events: WebhookEvent[] = JSON.parse(body).events ?? [];

  // LINE には即 200 を返し、処理は非同期で続行
  Promise.allSettled(events.map(handleEvent)).catch((err) =>
    console.error('イベント処理で例外:', err),
  );

  return c.text('OK');
});

// ---- イベント処理 ----
async function handleEvent(event: WebhookEvent): Promise<void> {
  if (event.type !== 'message') return;
  if (event.source.type !== 'group') return; // POC ではグループのみ対象

  const groupId = event.source.groupId;
  const message = event.message;

  let buffered: BufferedMessage | null = null;

  if (message.type === 'text') {
    buffered = {
      userId: event.source.userId,
      text: message.text,
      replyToken: event.replyToken,
      timestamp: event.timestamp,
    };
  } else if (message.type === 'image') {
    try {
      const { base64, mediaType } = await fetchLineImage(message.id);
      buffered = {
        userId: event.source.userId,
        imageBase64: base64,
        imageMediaType: mediaType,
        replyToken: event.replyToken,
        timestamp: event.timestamp,
      };
    } catch (err) {
      console.error('画像取得に失敗:', err);
      return;
    }
  } else {
    return; // 他タイプは POC では無視
  }

  appendToBuffer(groupId, buffered);
}

async function fetchLineImage(messageId: string): Promise<{
  base64: string;
  mediaType: 'image/jpeg' | 'image/png';
}> {
  const stream = await lineBlobClient.getMessageContent(messageId);
  const chunks: Buffer[] = [];
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    chunks.push(chunk);
  }
  const buffer = Buffer.concat(chunks);
  const mediaType = detectImageType(buffer) ?? 'image/jpeg';
  return { base64: buffer.toString('base64'), mediaType };
}

function detectImageType(
  buf: Buffer,
): 'image/jpeg' | 'image/png' | null {
  if (buf.length < 4) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  )
    return 'image/png';
  return null;
}

// ---- バッファ + デバウンス ----
function appendToBuffer(groupId: string, msg: BufferedMessage): void {
  let entry = groupBuffers.get(groupId);
  if (!entry) {
    entry = { messages: [], timer: null };
    groupBuffers.set(groupId, entry);
  }

  if (entry.timer) clearTimeout(entry.timer);
  entry.messages.push(msg);
  entry.timer = setTimeout(() => {
    flush(groupId).catch((err) => console.error('flush 失敗:', err));
  }, debounceMs);

  console.log(
    `[buffer] group=${groupId.slice(0, 6)}… size=${entry.messages.length} (${msg.text ? 'text' : 'image'})`,
  );
}

async function flush(groupId: string): Promise<void> {
  const entry = groupBuffers.get(groupId);
  if (!entry) return;
  groupBuffers.delete(groupId);

  const { messages } = entry;
  if (messages.length === 0) return;

  console.log(`[flush] Claude にまとめて送信 (${messages.length} 件)`);

  let result: ClaudeReply;
  try {
    result = await callClaude(messages);
  } catch (err) {
    console.error('Claude 呼び出し失敗:', err);
    return;
  }

  console.log(
    `[flush] mode=${result.mode} should_reply=${result.should_reply} recoveries=${result.stand_recoveries.length}`,
  );

  // スタンド花回収を保存
  if (result.stand_recoveries.length > 0) {
    try {
      await persistRecoveries(groupId, result.stand_recoveries);
      console.log(`[recovery] ${result.stand_recoveries.length} 件保存`);
    } catch (err) {
      console.error('回収情報の保存に失敗:', err);
    }
  }

  // 返信
  if (!result.should_reply || !result.reply_text.trim()) {
    console.log('[flush] silent (返信なし)');
    return;
  }

  const latestReplyToken = messages[messages.length - 1].replyToken;
  try {
    await lineClient.replyMessage({
      replyToken: latestReplyToken,
      messages: [{ type: 'text', text: result.reply_text }],
    });
    console.log('[flush] 返信完了');
  } catch (err) {
    console.error('LINE 返信失敗(reply token 期限切れの可能性):', err);
  }
}

// ---- 永続化 ----
async function persistRecoveries(
  groupId: string,
  recoveries: StandRecovery[],
): Promise<void> {
  await fs.mkdir(path.dirname(RECOVERY_FILE), { recursive: true });
  const lines = recoveries
    .map((r) =>
      JSON.stringify({
        ...r,
        group_id: groupId,
        received_at: new Date().toISOString(),
      }),
    )
    .join('\n');
  await fs.appendFile(RECOVERY_FILE, lines + '\n', 'utf8');
}

// ---- Claude 呼び出し ----
const SYSTEM_PROMPT = `あなたはプレミアガーデン(生花販売)の社内LINEグループに常駐するアシスタントです。
グループに投稿された画像と文章を見て、状況に応じて以下のいずれかのモードで応答してください。

【モードA: 注文書 + 花画像】
1枚目が注文書(伝票・手書きメモ・印刷された注文用紙など紙の書類)で、2枚目以降が花のアレンジメント写真の場合:
- 注文書から読み取れる内容(花材指定・色・サイズ・本数・用途・メッセージ・特記事項など)を整理
- 完成品の写真がその注文内容に合っているかをチェック
- 不一致・疑問点を具体的に指摘
- 写真からは判別しにくい点は「要確認」と書く

【モードB: 花画像 × 2 以上(見本 → 自店制作)】
1枚目も2枚目も花のアレンジメント写真の場合:
- 1枚目を「見本(顧客希望/参考イメージ)」、2枚目以降を「自店で制作したもの」として扱う
- 2枚目に不足している要素・違い・改善ポイントを具体的に提案
- 観点: 花材の種類、色のバランス、ボリューム、形・配置、特徴的な花の有無

【モードC: 単独画像 / 上記に当てはまらない単発画像】
- 写真の内容を簡潔に説明し、気になる点があれば指摘
- 文章で指示や質問があればそれに答える

【モードD: 回収言及(基本=スタンド花)】
重要な業務知識:
- このグループで「回収」とだけ書かれていれば、それは スタンド花の回収 を意味する(デフォルト)
- 特殊系の回収のみ「◯◯の回収」と前置きが付く(例:「アーチの回収」「装花の回収」)
- したがって recovery_type は基本「スタンド」とし、明示的に別の語が前置きされている時だけその語を入れる

テキストの中で「回収」が言及されている場合:
- 回収情報を構造化して stand_recoveries に格納する
- 抽出項目:
  - recovery_type: 基本「スタンド」。「◯◯の回収」と書かれていれば◯◯
  - date: 日付
  - location: 場所
  - stand_size: スタンドのサイズ(例「3万」)。スタンド以外の回収では null でよい
  - stand_count: 本数(数値)。なければ null
  - time_window: 時間帯
  - is_absolute: 「回収絶対」のような強い指示があれば true
  - notes: 補足(用途、宛先、その他特記事項)
- 不明な項目は null または空文字列にする
- 複数件あれば複数オブジェクトを配列に入れる
- reply_text の基本形:
  - スタンド回収: 「<日付><場所>スタンド回収、販売管理システム登録しました。」
  - 特殊回収: 「<日付><場所><type>回収、販売管理システム登録しました。」
  - 続けて要点を1〜2行で添える
  - 例: 「5/29港北区綱島東スタンド回収、販売管理システム登録しました。\n3万×4基、9-12時着、回収絶対の指示を確認しました。」

【モード silent: 反応不要】
- グループの雑談、確認応答(「承知しました」など)、botが介入する必要がない短いやり取り
- 注文書も花画像もスタンド回収言及もない場合
- should_reply を false、reply_text を空文字列、stand_recoveries を空配列にする

応答は必ず respond ツールを呼び出して返してください。

返信文のルール:
- モードA/B/C: 冒頭に「【モードA】」等を付け、要点を箇条書き(5〜10行程度)
- モードD: 上記の基本形 + 要点1〜2行
- 絵文字は使わない
- 確信が持てない点は「推測ですが」「写真からは判別できません」と書く`;

const RESPOND_TOOL: Anthropic.Messages.Tool = {
  name: 'respond',
  description:
    'LINEグループへの返信内容と、抽出したスタンド花回収情報を返す。silentの場合は何も返信しない。',
  input_schema: {
    type: 'object',
    properties: {
      mode: {
        type: 'string',
        enum: ['A', 'B', 'C', 'D', 'silent'],
        description: '判定したモード',
      },
      should_reply: {
        type: 'boolean',
        description: '返信するかどうか。silentの場合は false。',
      },
      reply_text: {
        type: 'string',
        description: 'LINEに返信する本文。silentなら空文字列。',
      },
      stand_recoveries: {
        type: 'array',
        description:
          '回収情報の抽出結果。モードDのみ1件以上、その他は空配列。「回収」とだけあれば recovery_type は「スタンド」がデフォルト。',
        items: {
          type: 'object',
          properties: {
            recovery_type: {
              type: 'string',
              description:
                '回収種別。基本「スタンド」、特殊系のみ「◯◯の回収」の◯◯部分(例「アーチ」「装花」)。',
            },
            date: { type: ['string', 'null'] },
            location: { type: ['string', 'null'] },
            stand_size: { type: ['string', 'null'] },
            stand_count: { type: ['number', 'null'] },
            time_window: { type: ['string', 'null'] },
            is_absolute: { type: 'boolean' },
            notes: { type: 'string' },
          },
          required: [
            'recovery_type',
            'date',
            'location',
            'stand_size',
            'stand_count',
            'time_window',
            'is_absolute',
            'notes',
          ],
        },
      },
    },
    required: ['mode', 'should_reply', 'reply_text', 'stand_recoveries'],
  },
};

async function callClaude(messages: BufferedMessage[]): Promise<ClaudeReply> {
  const content: Anthropic.Messages.ContentBlockParam[] = [
    {
      type: 'text',
      text: '以下はLINEグループの直近の投稿です。投稿順に並んでいます。画像にはラベル(画像1, 画像2…)を付けています。',
    },
  ];

  let imageIndex = 0;
  for (const m of messages) {
    if (m.imageBase64 && m.imageMediaType) {
      imageIndex += 1;
      content.push({ type: 'text', text: `--- 画像${imageIndex} ---` });
      content.push({
        type: 'image',
        source: {
          type: 'base64',
          media_type: m.imageMediaType,
          data: m.imageBase64,
        },
      });
    }
    if (m.text) {
      content.push({ type: 'text', text: `[テキスト投稿]\n${m.text}` });
    }
  }

  const response = await anthropic.messages.create({
    model: 'claude-sonnet-4-5',
    max_tokens: 1200,
    system: SYSTEM_PROMPT,
    tools: [RESPOND_TOOL],
    tool_choice: { type: 'tool', name: 'respond' },
    messages: [{ role: 'user', content }],
  });

  const toolUse = response.content.find((b) => b.type === 'tool_use');
  if (!toolUse || toolUse.type !== 'tool_use') {
    console.warn('Claude が respond ツールを呼び出しませんでした');
    return {
      mode: 'silent',
      should_reply: false,
      reply_text: '',
      stand_recoveries: [],
    };
  }

  return toolUse.input as ClaudeReply;
}

// ---- 起動 ----
serve({ fetch: app.fetch, port }, () => {
  console.log(`LINE bot listening on http://localhost:${port}`);
  console.log(`Webhook path: POST /webhook`);
  console.log(`Debounce: ${debounceMs / 1000}s`);
});

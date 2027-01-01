/**
 * server.js — メインサーバー
 *
 * GET /health をUptimeRobotが5分おきに叩くことで
 * Render.com無料プランのスリープ（15分無通信でスリープ）を防止する。
 */
require('dotenv').config();
const express = require('express');
const fs = require('fs');
const path = require('path');

const { dispatch } = require('./dispatcher');
const { LineClient } = require('./line');
const notify = require('./notify');
const logger = require('./lib/logger');

const app = express();
const startTime = Date.now();
const PORT = process.env.PORT || 3000;
const ENV = process.env.NODE_ENV || 'development';

const lineClient = new LineClient();

// LINE Webhookは生のbodyが必要なため先にraw bodyを保存
app.use('/webhook', express.raw({ type: 'application/json' }));

// ============================================================
// POST /webhook — LINE Webhook受信
// ============================================================
app.post('/webhook', async (req, res) => {
  const signature = req.headers['x-line-signature'];
  const body = req.body;

  // 署名検証（署名が無い・形がおかしい通信では例外になる。不合格として扱わないと、サーバーごと落ちる）
  let signed = false;
  try {
    signed = !!process.env.LINE_CHANNEL_SECRET && lineClient.verifySignature(body, signature);
  } catch (e) { /* 不合格のまま */ }
  if (!signed) {
    logger.warn('server', '署名検証失敗');
    return res.status(400).json({ error: 'invalid signature' });
  }

  // 即200を返す（LINE仕様: 処理を待たない）
  res.status(200).send('OK');

  // 非同期で処理
  try {
    const parsed = JSON.parse(body.toString('utf8'));
    for (const event of parsed.events || []) {
      if (event.type === 'message' && event.message.type === 'text' && event.source.type === 'user') {
        const userId = event.source.userId;
        if (!process.env.LINE_USER_ID || userId !== process.env.LINE_USER_ID) continue; // 持ち主以外には何もしない
        const userMessage = event.message.text;
        const replyToken = event.replyToken;
        dispatch(userId, userMessage, replyToken).catch(err => {
          logger.error('server', 'dispatch error', { error: err.message });
        });
      }
    }
  } catch (err) {
    logger.error('server', 'webhook parse error', { error: err.message });
  }
});

// ============================================================
// GET /health — UptimeRobot用ヘルスチェック
// ※ このエンドポイントをUptimeRobotが5分おきに叩くことで、
//   Render無料プランのスリープを防止する仕組みになっている。
// ============================================================
app.get('/health', (req, res) => {
  res.status(200).json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    uptime_seconds: Math.floor((Date.now() - startTime) / 1000),
    message: 'AI秘書 稼働中',
  });
});

// Google の許可は手元の tools/setup.js だけで取る。外から呼べる /oauth/callback は、使わないので置かない

// ============================================================
// 起動チェック
// ============================================================
async function startupCheck() {
  const results = [];
  const required = [
    'LINE_CHANNEL_ACCESS_TOKEN', 'LINE_CHANNEL_SECRET',
    'LINE_USER_ID'
  ];
  const optional = [
    'RENDER_GOOGLE_TOKEN_JSON', // Google の鍵は、全部この1つにまとまっている（tools/setup.js）
    'RENDER_GMAIL_TOKEN_JSON', // 返事のメールの件数だけを数える鍵（tools/setup.js mail）。無ければ、その行が出ないだけ
    'RENDER_GMAIL_LIST_JSON' // ほかのアカウントの、大事なメールの件数だけを数える鍵（tools/setup_mails.js）。無ければ、上の1つだけを数える
  ];

  for (const key of required) {
    results.push({ name: key, ok: !!process.env[key], fatal: true,
      message: process.env[key] ? '✅' : '❌ 未設定（必須）' });
  }
  for (const key of optional) {
    results.push({ name: key, ok: !!process.env[key], fatal: false,
      message: process.env[key] ? '✅' : '⚠️  未設定（この機能は無効）' });
  }

  // Google token check
  const hasGoogleToken = !!process.env.RENDER_GOOGLE_TOKEN_JSON ||
    fs.existsSync(path.join(__dirname, '../tokens/google_token.json'));
  results.push({ name: 'Google Token', ok: hasGoogleToken, fatal: false,
    message: hasGoogleToken ? '✅' : '⚠️  Googleトークンなし（Calendar/Gmail/Tasks無効）' });

  console.log('\n=== AI秘書 起動チェック ===');
  for (const r of results) console.log(`${r.message} ${r.name}`);

  const fatalErrors = results.filter(r => !r.ok && r.fatal);
  if (fatalErrors.length > 0) {
    console.error('\n❌ 必須設定が不足しています:');
    fatalErrors.forEach(f => console.error(`   - ${f.name}`));
  }

  const disabled = results.filter(r => !r.ok && !r.fatal);
  if (disabled.length > 0) {
    console.warn('\n⚠️  無効化された機能:');
    disabled.forEach(d => console.warn(`   - ${d.name}`));
  }

  console.log('\nサーバーを起動します...\n');
  return { fatalErrors, disabledFeatures: disabled };
}

// ============================================================
// 起動
// ============================================================
app.listen(PORT, async () => {
  await startupCheck();
  logger.info('server', `AI秘書 起動 PORT:${PORT} ENV:${ENV}`);
  notify.start(); // 朝8時・昼12時・夜8時のお知らせ
});

module.exports = app;

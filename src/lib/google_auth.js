'use strict';
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { google } = require('googleapis');
const logger = require('./logger');

const TOKEN_PATH = path.join(__dirname, '../../tokens/google_token.json');
const REFRESH_MARGIN_MS = 30 * 60 * 1000; // 30分前にプロアクティブリフレッシュ（旧: 10分）

// JSON.parse の失敗の文には中身の一部（鍵の先頭など）が入るので、そのまま外に出さない
function parseToken(text) {
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error('Googleトークンの形が正しくありません。貼り付けた中身（{ から } まで）を確かめてください');
  }
}

function loadTokenJson() {
  if (process.env.RENDER_GOOGLE_TOKEN_JSON) {
    return parseToken(process.env.RENDER_GOOGLE_TOKEN_JSON);
  }
  if (fs.existsSync(TOKEN_PATH)) {
    return parseToken(fs.readFileSync(TOKEN_PATH, 'utf8'));
  }
  throw new Error('Googleトークンが見つかりません。node tools/setup.js を実行して認証してください');
}

/** トークンファイルに保存（ディレクトリ存在時のみ） */
function saveTokenJson(tokenData) {
  const dir = path.dirname(TOKEN_PATH);
  if (fs.existsSync(dir)) {
    fs.writeFileSync(TOKEN_PATH, JSON.stringify(tokenData, null, 2));
    logger.info('google_auth', 'トークンファイルを更新しました');
  }
}

/**
 * refresh_token の健全性チェック
 * @returns {{ healthy: boolean, daysLeft: number|null, message: string }}
 */
function checkTokenHealth() {
  try {
    const tokenJson = loadTokenJson();

    // refresh_token_expires_in があれば7日制限（テストモード）を検出
    if (tokenJson.refresh_token_expires_in) {
      const expiresInSec = tokenJson.refresh_token_expires_in;
      const createdAt = tokenJson.refresh_token_created_at || 0;
      const expiresAt = createdAt + expiresInSec * 1000;
      const msLeft = expiresAt - Date.now();
      const daysLeft = msLeft / 86400000;

      if (msLeft <= 0) {
        return {
          healthy: false,
          daysLeft: 0,
          message: `refresh_tokenは既に失効しています（${Math.abs(Math.floor(daysLeft))}日前）。Google Cloud ConsoleでOAuthアプリを「本番」モードに変更し、node tools/setup.js を再実行してください`,
        };
      }
      if (daysLeft < 2) {
        return {
          healthy: false,
          daysLeft: Math.floor(daysLeft),
          message: `refresh_tokenの残り寿命: ${daysLeft.toFixed(1)}日。Google Cloud ConsoleでOAuthアプリを「本番」モードに変更してください（テストモードでは7日で失効します）`,
        };
      }
      // テストモードの警告（まだ動作はする）
      return {
        healthy: true,
        daysLeft: Math.floor(daysLeft),
        message: `⚠️ テストモード検出: refresh_tokenの残り${daysLeft.toFixed(1)}日。本番モードに変更すれば無期限になります`,
      };
    }

    // 許可した日からの日数だけでは止めない（期限の無い鍵なのに、朝夜の通知が6日で止まるため）。
    // 本当に切れたときは、鍵を使うところ（getAuthClient）で INVALID_GRANT になる
    return { healthy: true, daysLeft: null, message: 'トークンは正常です' };
  } catch (e) {
    return { healthy: false, daysLeft: null, message: `トークン読み込みエラー: ${e.message}` };
  }
}

async function getAuthClient() {
  let tokenJson;
  try {
    tokenJson = loadTokenJson();
  } catch (e) {
    throw new Error(`Google認証エラー: ${e.message}`);
  }

  // refresh_token の健全性チェック
  const health = checkTokenHealth();
  if (!health.healthy) {
    logger.error('google_auth', health.message);
  } else if (health.daysLeft !== null && health.daysLeft < 5) {
    logger.warn('google_auth', health.message);
  }

  // 許可の道具（tools/setup.js）は、鍵のファイルの分も同じ1つにまとめて入れる。無いときだけ環境変数を使う
  const { client_id, client_secret, ...saved } = tokenJson;
  const clientId = client_id || process.env.GOOGLE_CLIENT_ID;
  const clientSecret = client_secret || process.env.GOOGLE_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    throw new Error('Google認証エラー: 鍵のファイルの分が入っていません。node tools/setup.js をやり直してください');
  }

  const oauth2 = new google.auth.OAuth2(
    clientId,
    clientSecret,
    process.env.GOOGLE_REDIRECT_URI || 'http://localhost:3000/oauth/callback'
  );
  oauth2.setCredentials(saved);

  // プロアクティブリフレッシュ: 期限30分前 OR 期限が不明な場合は毎回リフレッシュ試行
  const expiry = tokenJson.expiry_date;
  const needsRefresh = !expiry || Date.now() > expiry - REFRESH_MARGIN_MS;

  if (needsRefresh) {
    try {
      logger.info('google_auth', 'アクセストークンを自動リフレッシュ中...');
      const { credentials } = await oauth2.refreshAccessToken();
      oauth2.setCredentials(credentials);

      // リフレッシュ成功 → refresh_token_created_at をリセット（生存証明）
      const merged = {
        ...tokenJson,
        ...credentials,
        refresh_token_created_at: tokenJson.refresh_token_created_at,
        // refresh_token が新たに返された場合は created_at も更新
        ...(credentials.refresh_token && credentials.refresh_token !== tokenJson.refresh_token
          ? { refresh_token_created_at: Date.now() }
          : {}),
      };
      saveTokenJson(merged);
      logger.info('google_auth', 'アクセストークンのリフレッシュ完了');
    } catch (e) {
      const detail = e?.response?.data?.error || e.message || String(e);
      const isInvalidGrant = detail === 'invalid_grant' || String(e).includes('invalid_grant');

      if (isInvalidGrant) {
        logger.error('google_auth', 'INVALID_GRANT検出 — refresh_token失効', { error: detail });
        const err = new Error(
          'INVALID_GRANT（Google の許可が切れました）\n\n' +
          '直し方：パソコンで node tools/setup.js をもう一度動かして許可を取り直し、' +
          'できた google_token.json の中身を、Render の RENDER_GOOGLE_TOKEN_JSON に入れ直してください。\n' +
          '（Claude に「LINE秘書の許可が切れた」と言えば、順番に案内します）'
        );
        err.code = 'INVALID_GRANT';
        throw err;
      }

      // INVALID_GRANT以外のリフレッシュ失敗（ネットワーク障害等）
      // → access_tokenがまだ有効かもしれないので、スロー前に一度APIを試す
      logger.warn('google_auth', `リフレッシュ失敗（${detail}）。既存トークンで続行を試みます`);
    }
  }

  return oauth2;
}

module.exports = { getAuthClient, checkTokenHealth };

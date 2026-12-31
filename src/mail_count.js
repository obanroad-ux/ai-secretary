/**
 * mail_count.js — 札「返事が来た」が付いた、未読メールの件数だけを数える
 *
 * ・予定や ToDo とは別の Google アカウントの鍵を使う（環境変数 RENDER_GMAIL_TOKEN_JSON）
 * ・取る許可は「札」だけ（gmail.labels）。差出人・件名・本文は、この鍵では読めない
 * ・鍵が入っていなければ、この機能は眠ったまま（お知らせに何も足さない）
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { google } = require('googleapis');

const LABEL = '返事が来た';
const TOKEN_PATH = path.join(__dirname, '../tokens/gmail_token.json');

const ready = () => !!process.env.RENDER_GMAIL_TOKEN_JSON || fs.existsSync(TOKEN_PATH);

function readKey() {
  let key;
  try {
    key = JSON.parse(process.env.RENDER_GMAIL_TOKEN_JSON || fs.readFileSync(TOKEN_PATH, 'utf8'));
  } catch (e) {
    key = null; // 失敗の文には鍵の一部が入ることがあるので、そのまま外に出さない
  }
  if (!key || !key.client_id || !key.client_secret || !key.refresh_token) {
    throw new Error('メールの鍵の形が正しくありません。貼り付けた中身（{ から } まで）を確かめてください');
  }
  return key;
}

/**
 * @param {string} name 数える札の名前（受信トレイは INBOX）
 * @returns {Promise<number>} 未読の件数。許可が切れていたら code が INVALID_GRANT のエラー
 */
async function count(name = LABEL) {
  const key = readKey();
  const auth = new google.auth.OAuth2(key.client_id, key.client_secret);
  auth.setCredentials({ refresh_token: key.refresh_token });
  const { labels } = google.gmail({ version: 'v1', auth }).users;
  try {
    const all = (await labels.list({ userId: 'me' })).data.labels || [];
    const label = all.find(l => l.name === name);
    if (!label) throw Object.assign(new Error(`札「${name}」が見つかりません`), { code: 'NO_LABEL' });
    return (await labels.get({ userId: 'me', id: label.id })).data.messagesUnread || 0;
  } catch (e) {
    const why = (e && e.response && e.response.data && e.response.data.error) || '';
    if (why === 'invalid_grant' || String(e).includes('invalid_grant')) {
      throw Object.assign(new Error('INVALID_GRANT（メールの許可が切れました）'), { code: 'INVALID_GRANT' });
    }
    throw e;
  }
}

module.exports = { ready, count, LABEL };

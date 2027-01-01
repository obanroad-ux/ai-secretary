/**
 * mail_count.js — Gmail の札が付いた、未読メールの件数だけを数える
 *
 * ・予定や ToDo とは別の Google アカウントの鍵を使う
 *     1つ目     … 環境変数 RENDER_GMAIL_TOKEN_JSON。札「返事が来た」（tools/setup.js mail で取る）
 *     2つ目から … 環境変数 RENDER_GMAIL_LIST_JSON。呼び名と札の名前も、この中に入れる（tools/setup_mails.js で取る）
 * ・呼び名は鍵の側にだけ置く。公開しているコードには書かない
 * ・取る許可は「札」だけ（gmail.labels）。差出人・件名・本文は、この鍵では読めない
 * ・鍵が入っていなければ、この機能は眠ったまま（お知らせに何も足さない）
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { google } = require('googleapis');

const LABEL = '返事が来た';
const FIRST = { env: 'RENDER_GMAIL_TOKEN_JSON', file: path.join(__dirname, '../tokens/gmail_token.json') };
const LIST = { env: 'RENDER_GMAIL_LIST_JSON', file: path.join(__dirname, '../tokens/gmail_list.json') };

const has = (k) => !!process.env[k.env] || fs.existsSync(k.file);
const ready = () => has(FIRST) || has(LIST);

function read(k) {
  try {
    return JSON.parse(process.env[k.env] || fs.readFileSync(k.file, 'utf8'));
  } catch (e) {
    return null; // 失敗の文には鍵の一部が入ることがあるので、そのまま外に出さない
  }
}

const badKey = () => new Error('メールの鍵の形が正しくありません。貼り付けた中身を、はじめから終わりまで確かめてください');

function tell(e) { // 許可が切れたことが、あとで分かるようにする
  const why = (e && e.response && e.response.data && e.response.data.error) || '';
  if (why === 'invalid_grant' || String(e).includes('invalid_grant')) {
    throw Object.assign(new Error('INVALID_GRANT（メールの許可が切れました）'), { code: 'INVALID_GRANT' });
  }
  throw e;
}

/**
 * 札の一覧を開く。許可が切れていたら code が INVALID_GRANT のエラー
 * @param {object} key 鍵（client_id・client_secret・refresh_token）
 * @returns {Promise<{names: string[], unread: function(string): Promise<number>}>}
 *   names＝札の名前／unread(札の名前)＝未読の件数（受信トレイは INBOX。札が無ければ code が NO_LABEL のエラー）
 */
async function open(key) {
  if (!key || !key.client_id || !key.client_secret || !key.refresh_token) throw badKey();
  const auth = new google.auth.OAuth2(key.client_id, key.client_secret);
  auth.setCredentials({ refresh_token: key.refresh_token });
  const { labels } = google.gmail({ version: 'v1', auth }).users;
  const all = (await labels.list({ userId: 'me' }).catch(tell)).data.labels || [];
  return {
    names: all.map(l => l.name),
    async unread(name) {
      const label = all.find(l => l.name === name);
      if (!label) throw Object.assign(new Error(`札「${name}」が見つかりません`), { code: 'NO_LABEL' });
      return (await labels.get({ userId: 'me', id: label.id }).catch(tell)).data.messagesUnread || 0;
    },
  };
}

/** 1つ目のアカウントだけを数える（tools/setup.js が、許可を取った直後に使う） */
const count = async (name = LABEL) => (await open(read(FIRST))).unread(name);

/**
 * 数えるアカウントの一覧。鍵そのものは外に渡さない
 * @returns {{name: string, label: string, count: function(): Promise<number>}[]}
 */
function accounts() {
  const rows = [];
  if (has(FIRST)) rows.push({ name: '問い合わせの返事', label: LABEL, key: read(FIRST) });
  if (has(LIST)) {
    const list = read(LIST);
    // 形がちがうときは「1つ読めなかった」ことにする（だまって数えないままにしない）
    (Array.isArray(list) && list.length ? list : [null]).forEach((key, i) => {
      rows.push({ name: String((key && key.name) || `追加のメール${i + 1}`).slice(0, 20), label: key && key.label, key });
    });
  }
  return rows.map(({ name, label, key }) => ({
    name,
    label,
    async count() {
      if (!label) throw badKey();
      return (await open(key)).unread(label);
    },
  }));
}

module.exports = { ready, accounts, count, open, LABEL };

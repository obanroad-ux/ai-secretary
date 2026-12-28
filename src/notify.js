/**
 * notify.js — 朝8時と夜8時のお知らせ（日本時間）
 *
 * サーバーの中で時計を見て、LINE へ1通ずつ送る。
 * （GitHub Actions の morning-briefing.yml は使わない。両方動かすと2通届く）
 *
 * ・スマホの通知とトーク一覧に出るのは件数だけ（altText）。予定の名前は、トークを開いたときだけ見える
 * ・同じ回には同じ印（リトライキー）を付ける。途中でサーバーが入れ替わっても、届くのは1通だけ
 * ・記録には、件数と失敗の理由だけを書く（予定や ToDo の名前は書かない）
 */
'use strict';
const crypto = require('crypto');
const { GoogleCalendarClient } = require('./calendar');
const todo = require('./todo');
const { LineClient } = require('./line');
const logger = require('./lib/logger');

const SLOTS = [
  { kind: 'morning', hour: 8, name: '朝' },
  { kind: 'evening', hour: 20, name: '夜' },
];
const LOOK_EVERY_MS = 30 * 1000; // 時計を見る間隔
const WINDOW_MIN = 30;           // この分数を過ぎたら、その回は送らない
const MAX_TRIES = 10;            // 1回のお知らせで試す数
const READ_TRIES = 4;            // 予定を読めないとき、この回数までは読み直しを待つ
const JOB_LIMIT_MS = 60 * 1000;  // 1回の作業がこれより長いときは、いったんあきらめて次の見回りでやり直す
const MAX_LINES = 15;            // 1通に並べる数

// ── 日本時間（サーバーの時計の設定に左右されないよう、9時間足して UTC の読み方で読む）──
const DAY = 24 * 3600 * 1000;
const jst = (ms) => new Date(ms + 9 * 3600 * 1000);
const ymd = (ms) => jst(ms).toISOString().slice(0, 10);
const hm = (iso) => jst(Date.parse(iso)).toISOString().slice(11, 16);
function dayLabel(date) {
  const d = new Date(`${date}T00:00:00Z`);
  return `${d.getUTCMonth() + 1}月${d.getUTCDate()}日（${'日月火水木金土'[d.getUTCDay()]}）`;
}

const reason = (e) => String((e && e.message) || e).split('\n')[0].slice(0, 120);

function clip(s, max = 60) {
  const c = [...String(s).replace(/\s+/g, ' ').trim()];
  return c.length > max ? c.slice(0, max).join('') + '…' : c.join('');
}

function eventLine(e, date) {
  const title = clip(e.title);
  if (!e.start || e.start.length <= 10) return `終日　${title}`;
  const from = ymd(Date.parse(e.start)) < date ? '' : hm(e.start);                // 前の日から続く予定は、始まりを書かない
  const to = !e.end || ymd(Date.parse(e.end)) > date ? '' : hm(e.end);            // 次の日へ続く予定は、終わりを書かない
  return from || to ? `${from}〜${to}　${title}` : `終日　${title}`;
}

function todoLine(t) {
  return `・${clip(t.title)}${t.due_date ? `（${Number(t.due_date.slice(5, 7))}/${Number(t.due_date.slice(8, 10))}まで）` : ''}`;
}

function listText(lines, more) {
  if (lines.length <= MAX_LINES) return lines.join('\n');
  return [...lines.slice(0, MAX_LINES), `ほか${lines.length - MAX_LINES}件（「${more}」と送ると全部見られます）`].join('\n');
}

/**
 * お知らせを1通作る。
 * @param {'morning'|'evening'} kind 朝＝今日の予定と ToDo／夜＝明日の予定
 * @param {number} now 今の時刻（ミリ秒）
 * @param {boolean} anyway true＝読めなくても「読めませんでした」と書いて作る／false＝読めなければ null（あとで読み直す）
 */
async function build(kind, now, anyway) {
  const morning = kind === 'morning';
  const date = ymd(morning ? now : now + DAY);
  const day = morning ? '今日' : '明日';
  let events = null, todos = null, expired = false;

  try {
    events = await new GoogleCalendarClient().listEvents(date, 1);
  } catch (e) {
    expired = !!e && e.code === 'INVALID_GRANT';
    logger.warn('notify', '予定を読めませんでした', { error: reason(e) });
    if (!anyway && !expired) return null;
  }
  if (morning && !expired) {
    try {
      todos = await todo.list('pending');
    } catch (e) {
      if (!anyway) return null; // 理由は todo.js が記録する
    }
  }

  // 通知に出る文（件数だけ）
  let alt;
  if (!events) alt = `${day}の予定を読めませんでした`;
  else if (!events.length && todos && !todos.length) alt = `${day}の予定とToDoはありません`;
  else if (!events.length) alt = `${day}の予定はありません${todos ? `。ToDoは${todos.length}件です` : ''}`;
  else alt = `${day}の予定は${events.length}件${todos && todos.length ? `・ToDoは${todos.length}件` : ''}です`;

  // 開いたときに見える中身
  const blocks = [];
  if (expired) blocks.push('Google の許可が切れたため、予定を読めませんでした。\nパソコンの Claude に「LINE秘書の許可が切れた」と言ってください。');
  else if (!events) blocks.push('予定を読めませんでした。\n（予定が無いという意味ではありません。カレンダーのアプリで確かめてください）');
  else if (!events.length) blocks.push('予定はありません');
  else blocks.push(listText(events.map(e => eventLine(e, date)), `${day}の予定`));

  if (morning && !expired) {
    if (!todos) blocks.push('ToDo を読めませんでした');
    else if (!todos.length) blocks.push('ToDo はありません');
    else {
      // 期限の近い順。期限の無いものは後ろに、もとの順のまま
      const far = '9999';
      const sorted = todos.map((t, i) => [t, i]).sort((a, b) => (a[0].due_date || far).localeCompare(b[0].due_date || far) || a[1] - b[1]).map(x => x[0]);
      blocks.push(`ToDo（${todos.length}件）\n` + listText(sorted.map(todoLine), 'TODO見せて'));
    }
  }

  const text = (t, more = {}) => ({ type: 'text', text: t, wrap: true, size: 'md', ...more });
  return {
    type: 'flex',
    altText: alt,
    contents: {
      type: 'bubble',
      body: {
        type: 'box', layout: 'vertical', spacing: 'md',
        contents: [
          text(`${day} ${dayLabel(date)}`, { weight: 'bold', size: 'lg' }),
          ...blocks.flatMap(b => [{ type: 'separator' }, text(b)]),
        ],
      },
    },
  };
}

// 同じ回なら同じ印になる。ほかの人のボットと重ならないよう、持ち主の番号も混ぜる
function keyOf(slot) {
  const h = crypto.createHash('sha256').update(`${process.env.LINE_USER_ID}|${slot}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

// 送れたら true・この回がもう届いていたら false
async function push(message, slot) {
  try {
    await new LineClient().client.pushMessage({ to: process.env.LINE_USER_ID, messages: [message] }, keyOf(slot));
    return true;
  } catch (e) {
    if (!e || e.status !== 409) throw e; // 409＝この回はもう届いている
    return false;
  }
}

async function send(message, slot) {
  try {
    return await push(message, slot);
  } catch (e) {
    if (!e || e.status !== 400) throw e;
    // 形を断られたときは、件数だけの短い文で送る（予定の名前は出さない）
    logger.warn('notify', '形を断られたので、件数だけの文で送ります');
    return push({ type: 'text', text: `${message.altText}\n（中身は「今日の予定」「明日の予定」と送ると見られます）` }, `${slot}|text`);
  }
}

function within(work, ms) {
  let timer;
  const limit = new Promise((_, no) => { timer = setTimeout(() => no(new Error('時間切れ')), ms); });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

// ── 見回り ──────────────────────────────────
let busy = false;
let turn = { slot: '', tries: 0, done: false };

async function tick(now = Date.now()) {
  const d = jst(now);
  const min = d.getUTCHours() * 60 + d.getUTCMinutes();
  const s = SLOTS.find(x => min >= x.hour * 60 && min < x.hour * 60 + WINDOW_MIN);
  if (!s || busy) return;

  const slot = `${ymd(now)}|${s.kind}`;
  if (turn.slot !== slot) turn = { slot, tries: 0, done: false };
  if (turn.done || turn.tries >= MAX_TRIES) return;

  const mine = turn;
  mine.tries++;
  busy = true;
  try {
    const sent = await within((async () => {
      const message = await build(s.kind, now, mine.tries >= READ_TRIES);
      return message ? send(message, slot) : null; // null＝読めなかった。次の見回りで読み直す
    })(), JOB_LIMIT_MS);
    if (sent !== null) {
      mine.done = true;
      logger.info('notify', `${s.name}のお知らせ${sent ? 'を送りました' : 'は、もう届いていました'}（${mine.tries}回目）`);
    }
  } catch (e) {
    logger.error('notify', `${s.name}のお知らせを送れませんでした（${mine.tries}回目）`, { error: reason(e) });
  } finally {
    busy = false;
  }
}

// 起動したとき、朝と夜の分を作って、LINE の点検だけに通す（送らない）。形・鍵・Google がそろっているかが記録で分かる
async function check(now = Date.now()) {
  for (const s of SLOTS) {
    try {
      const message = await within(build(s.kind, now, true), JOB_LIMIT_MS);
      await within(new LineClient().client.validatePush({ messages: [message] }), JOB_LIMIT_MS);
      logger.info('notify', `${s.name}のお知らせ：LINE の点検に合格「${message.altText}」`);
    } catch (e) {
      logger.warn('notify', `${s.name}のお知らせ：点検で止まりました`, { error: reason(e) });
    }
  }
}

function start() {
  if (!process.env.LINE_USER_ID || !process.env.LINE_CHANNEL_ACCESS_TOKEN) {
    logger.warn('notify', 'LINE の設定が足りないので、お知らせは止めておきます');
    return;
  }
  setInterval(() => { tick().catch(() => {}); }, LOOK_EVERY_MS);
  logger.info('notify', `お知らせの時刻：${SLOTS.map(s => `${s.name}${s.hour}時`).join('・')}（日本時間）`);
  check().catch(() => {});
}

module.exports = { start, tick, check, build };

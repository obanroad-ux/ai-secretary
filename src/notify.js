/**
 * notify.js — 朝8時・昼12時・夜8時のお知らせ（日本時間）
 *
 * サーバーの中で時計を見て、LINE へ1通ずつ送る。
 * （GitHub Actions の morning-briefing.yml は使わない。両方動かすと2通届く）
 *
 * ・スマホの通知とトーク一覧に出るのは件数だけ（altText）。予定の名前は、トークを開いたときだけ見える
 * ・同じ回には同じ印（リトライキー）を付ける。途中でサーバーが入れ替わっても、届くのは1通だけ
 * ・記録には、件数と失敗の理由だけを書く（予定や ToDo の名前は書かない）
 * ・メールは、札が付いた未読の件数だけ（mail_count.js）。昼はメールだけで、0件なら送らない
 */
'use strict';
const crypto = require('crypto');
const { GoogleCalendarClient } = require('./calendar');
const todo = require('./todo');
const mail = require('./mail_count');
const { LineClient } = require('./line');
const logger = require('./lib/logger');

const SLOTS = [
  { kind: 'morning', hour: 8, name: '朝' },
  { kind: 'noon', hour: 12, name: '昼' }, // メールだけ
  { kind: 'evening', hour: 20, name: '夜' },
];
const slots = () => SLOTS.filter(s => s.kind !== 'noon' || mail.ready()); // メールの鍵が無ければ、昼は無い
const LOOK_EVERY_MS = 30 * 1000; // 時計を見る間隔
const WINDOW_MIN = 30;           // この分数を過ぎたら、その回は送らない
const MAX_TRIES = 10;            // この回数までは、見回りのたびに試す
const SLOW_MS = 2 * 60 * 1000;   // そのあとは、枠の終わりまで2分おきに試す（LINE の不調が続くとき）
const READ_TRIES = 4;            // 予定を読めないとき、この回数までは読み直しを待つ
const JOB_LIMIT_MS = 60 * 1000;  // 1回の作業がこれより長いときは、いったんあきらめて次の見回りでやり直す
const MAIL_LIMIT_MS = 15 * 1000; // メールの件数を待つ時間（アカウントごと。全部を同時に数える）
const MAX_LINES = 15;            // 1通に並べる数
const SOON_DAYS = 7;             // 朝に並べる ToDo は、期限切れと、この日数の先まで（残りは件数だけ）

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

function todoLine(t, i) {
  return `${i + 1}. ${clip(t.title)}${t.due_date ? `（${Number(t.due_date.slice(5, 7))}/${Number(t.due_date.slice(8, 10))}まで）` : ''}`;
}

function listText(lines, more) {
  if (lines.length <= MAX_LINES) return lines.join('\n');
  return [...lines.slice(0, MAX_LINES), `ほか${lines.length - MAX_LINES}件（「${more}」と送ると全部見られます）`].join('\n');
}

// メールの未読の件数を、アカウントごとに数える。1つが読めなくても、ほかは数える。鍵が無ければ null（お知らせに何も書かない）
async function readMail() {
  if (!mail.ready()) return null;
  const all = await Promise.all(mail.accounts().map(async ({ name, label, count }) => {
    try {
      return { name, label, count: await within(count(), MAIL_LIMIT_MS) };
    } catch (e) {
      logger.warn('notify', `メール「${name}」の件数を読めませんでした`, { error: reason(e) });
      return { name, label, count: 0, failed: true, expired: !!e && e.code === 'INVALID_GRANT' };
    }
  }));
  return {
    all,
    what: all.length === 1 && all[0].label === mail.LABEL ? '返事のメール' : '大事なメール',
    count: all.reduce((n, a) => n + a.count, 0),
    failed: all.some(a => a.failed),
    again: all.some(a => a.failed && !a.expired), // 読み直せば、読めるかもしれない
  };
}

function mailBlock({ all, what, count }) {
  const TELL = 'パソコンの Claude に「LINE秘書のメールの許可が切れた」と言ってください。';
  if (all.length === 1) {
    const [one] = all;
    if (one.expired) return `メールの許可が切れたため、${what}の件数を読めませんでした。\n${TELL}`;
    if (one.failed) return `${what}の件数を読めませんでした。\n（返事が無いという意味ではありません。Gmail で確かめてください）`;
    return count ? `${what}：未読${count}件\n（Gmail の札「${one.label}」にあります）` : `${what}：未読はありません`;
  }

  const names = (rows) => rows.map(a => `「${a.name}」`).join('');
  const some = all.filter(a => a.count);
  const cut = all.filter(a => a.expired);
  const lost = all.filter(a => a.failed && !a.expired);
  const lines = [];
  if (some.length) {
    lines.push(`${what}：未読${count}件`, ...some.map(a => `・${a.name} ${a.count}件`));
    lines.push(`（Gmail の札${[...new Set(some.map(a => `「${a.label}」`))].join('')}にあります）`);
  } else if (all.some(a => !a.failed)) {
    lines.push(`${what}：${cut.length || lost.length ? '読めた分に、' : ''}未読はありません`);
  }
  if (lost.length) lines.push(`${names(lost)}は、件数を読めませんでした。`, '（メールが無いという意味ではありません。Gmail で確かめてください）');
  if (cut.length) lines.push(`${names(cut)}は、許可が切れたため件数を読めませんでした。`, TELL);
  return lines.join('\n');
}

// LINE に出す形にする。alt＝通知に出る文（件数だけ）
function flex(alt, title, blocks) {
  const text = (t, more = {}) => ({ type: 'text', text: t, wrap: true, size: 'md', ...more });
  return {
    type: 'flex',
    altText: alt,
    contents: {
      type: 'bubble',
      body: {
        type: 'box', layout: 'vertical', spacing: 'md',
        contents: [
          text(title, { weight: 'bold', size: 'lg' }),
          ...blocks.flatMap(b => [{ type: 'separator' }, text(b)]),
        ],
      },
    },
  };
}

// 昼の1通（メールだけ）。0件なら { skip: true }＝送らない
async function buildNoon(now, anyway, always) {
  const m = await readMail();
  if (!m) return { skip: true };
  if (m.again && !anyway) return null;
  if (!m.failed && !m.count && !always) return { skip: true };
  const alt = m.failed && !m.count ? `${m.what}の件数を読めませんでした` : `${m.what}は${m.count}件です（未読）`;
  return { message: flex(alt, `お昼 ${dayLabel(ymd(now))}`, [mailBlock(m)]), numbered: [], more: '' };
}

/**
 * お知らせを1通作る。
 * @param {'morning'|'noon'|'evening'} kind 朝＝今日の予定と ToDo／昼＝メール／夜＝明日の予定
 * @param {number} now 今の時刻（ミリ秒）
 * @param {boolean} anyway true＝読めなくても「読めませんでした」と書いて作る／false＝読めなければ null（あとで読み直す）
 * @param {boolean} always true＝昼に0件でも作る（起動の点検で形を確かめるため）
 * @returns {{message: object, numbered: object[]}|{skip: true}|null} numbered＝番号を付けて並べた ToDo（「1番を完了」で使う）
 */
async function build(kind, now, anyway, always) {
  if (kind === 'noon') return buildNoon(now, anyway, always);
  const morning = kind === 'morning';
  const date = ymd(morning ? now : now + DAY);
  const day = morning ? '今日' : '明日';
  let events = null, todos = null, expired = false, numbered = [];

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

  const mails = await readMail();
  if (mails && mails.again && !anyway) return null;

  // 通知に出る文（件数だけ）
  let alt;
  if (!events) alt = `${day}の予定を読めませんでした`;
  else if (!events.length && todos && !todos.length) alt = `${day}の予定とToDoはありません`;
  else if (!events.length) alt = `${day}の予定はありません${todos ? `。ToDoは${todos.length}件です` : ''}`;
  else alt = `${day}の予定は${events.length}件${todos && todos.length ? `・ToDoは${todos.length}件` : ''}です`;
  if (mails && mails.count) alt += `。${mails.what}は${mails.count}件です`;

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
      // 期限の近い順に並んでいる（todo.js の list）。朝に並べるのは、期限切れと1週間先まで
      const limit = ymd(now + SOON_DAYS * DAY);
      numbered = todos.filter(t => t.due_date && t.due_date <= limit).slice(0, MAX_LINES);
      const rest = todos.length - numbered.length;
      blocks.push([
        `ToDo（${todos.length}件）`,
        ...(numbered.length ? numbered.map(todoLine) : ['1週間以内の用事はありません']),
        ...(rest ? [`${numbered.length ? 'ほか' : 'その先に'}${rest}件（「TODO見せて」と送ると全部見られます）`] : []),
      ].join('\n'));
      if (numbered.length) blocks.push('終えたら「1番を完了」と送ってください');
    }
  }
  if (mails) blocks.push(mailBlock(mails));

  return { message: flex(alt, `${day} ${dayLabel(date)}`, blocks), numbered };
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

async function send(made, slot) {
  const { message } = made;
  try {
    return await push(message, slot);
  } catch (e) {
    if (!e || e.status !== 400) throw e;
    // 形を断られたときは、件数だけの短い文で送る（予定の名前は出さない）
    logger.warn('notify', '形を断られたので、件数だけの文で送ります');
    made.numbered = [];                           // 番号は見せていない
    const more = made.more === undefined ? '\n（中身は「今日の予定」「明日の予定」と送ると見られます）' : made.more;
    return push({ type: 'text', text: message.altText + more }, `${slot}|text`);
  }
}

function within(work, ms) {
  let timer;
  const limit = new Promise((_, no) => { timer = setTimeout(() => no(new Error('時間切れ')), ms); });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

// ── 見回り ──────────────────────────────────
let busy = false;
let turn = { slot: '', tries: 0, done: false, at: 0 };

async function tick(now = Date.now()) {
  const d = jst(now);
  const min = d.getUTCHours() * 60 + d.getUTCMinutes();
  const s = slots().find(x => min >= x.hour * 60 && min < x.hour * 60 + WINDOW_MIN);
  if (!s || busy) return;

  const slot = `${ymd(now)}|${s.kind}`;
  if (turn.slot !== slot) turn = { slot, tries: 0, done: false, at: 0 };
  if (turn.done || (turn.tries >= MAX_TRIES && now - turn.at < SLOW_MS)) return;

  const mine = turn;
  mine.tries++;
  mine.at = now;
  busy = true;
  try {
    const sent = await within((async () => {
      const made = await build(s.kind, now, mine.tries >= READ_TRIES);
      if (!made) return null;                      // 読めなかった。次の見回りで読み直す
      if (made.skip) return 'none';                // 昼に、未読のメールが無かった
      const fresh = await send(made, slot);
      if (fresh && made.numbered.length) todo.remember(made.numbered); // 届いた一覧の番号だけを覚える（「1番を完了」で使う）
      return fresh;
    })(), JOB_LIMIT_MS);
    if (sent !== null) {
      mine.done = true;
      const how = sent === 'none' ? 'は、0件なので送りません' : sent ? 'を送りました' : 'は、もう届いていました';
      logger.info('notify', `${s.name}のお知らせ${how}（${mine.tries}回目）`);
    }
  } catch (e) {
    logger.error('notify', `${s.name}のお知らせを送れませんでした（${mine.tries}回目）`, { error: reason(e) });
  } finally {
    busy = false;
  }
}

// 起動したとき、朝・昼・夜の分を作って、LINE の点検だけに通す（送らない）。形・鍵・Google がそろっているかが記録で分かる
async function check(now = Date.now()) {
  for (const s of slots()) {
    try {
      const { message } = await within(build(s.kind, now, true, true), JOB_LIMIT_MS);
      await within(new LineClient().client.validatePush({ messages: [message] }), JOB_LIMIT_MS);
      logger.info('notify', `${s.name}のお知らせ：LINE の点検に合格「${message.altText}」`);
    } catch (e) {
      logger.warn('notify', `${s.name}のお知らせ：点検で止まりました`, { error: reason(e) });
    }
  }
  const mails = await readMail();
  if (mails) logger.info('notify', `メールの件数：${mails.all.length}つのうち${mails.all.filter(a => !a.failed).length}つを読めました`);
}

function start() {
  if (!process.env.LINE_USER_ID || !process.env.LINE_CHANNEL_ACCESS_TOKEN) {
    logger.warn('notify', 'LINE の設定が足りないので、お知らせは止めておきます');
    return;
  }
  setInterval(() => { tick().catch(() => {}); }, LOOK_EVERY_MS);
  logger.info('notify', `お知らせの時刻：${slots().map(s => `${s.name}${s.hour}時`).join('・')}（日本時間）`);
  check().catch(() => {});
}

module.exports = { start, tick, check, build };

// メールの件数を数えるアカウントの許可を、まとめて取る道具（このパソコンで動かす）
// 使い方: node tools/setup_mails.js "一覧のファイル"
//   一覧 = [{ "name": "呼び名", "email": "アドレス", "label": "数える札", "only": "そのアカウントにしか無い札" }, …]
//   （アドレスが入るので、一覧はこのフォルダに置かない。only は無くてもよい。取りちがえに気づくために使う）
// ・Google の許可の画面が、1つずつ順に出る。取る許可は「札」だけ（差出人・件名・本文は読めない）
// ・取れた分は、そのつど tokens/gmail_list.json に入る。もう一度動かすと、使える分は飛ばして、足りない分だけを聞く
// ・全部そろったときだけ、正常に終わる
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { google } = require('googleapis');
const mail = require('../src/mail_count');

// 許可はこの1つだけ。ほかの許可（アドレスを見る、など）を足すと、画面とチェックの欄が増える
const SCOPE = 'https://www.googleapis.com/auth/gmail.labels';
const HERE = process.env.SETUP_URL || 'http://127.0.0.1:3000';
const TOKENS = path.join(__dirname, '../tokens');
const SAVE = path.join(TOKENS, 'gmail_list.json');

function stop(...lines) {
  console.error('\n❌ ' + lines.join('\n   '));
  process.exit(1);
}
const json = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch (e) { return null; } };
const esc = (s) => String(s).replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`);
const reason = (e) => String((e && e.message) || e).split('\n')[0].slice(0, 300);

// ── 一覧 ──
function readList(file) {
  const rows = file && json(file);
  const whole = Array.isArray(rows) && rows.length && rows.every(r => r && r.name && r.email && r.label)
    && ['name', 'email'].every(k => new Set(rows.map(r => r[k])).size === rows.length);
  return whole ? rows : stop('一覧のファイルを読めません。', '使い方: node tools/setup_mails.js "一覧のファイル"');
}

// ── 鍵のファイル（中身は画面に出さない）──
// ダウンロードフォルダの、いちばん新しいもの。ほかの用事で使っている鍵（予定・1つ目のメール）は外す
function findClient(saved) {
  const used = ['google_token.json', 'gmail_token.json'].map(n => (json(path.join(TOKENS, n)) || {}).client_id).filter(Boolean);
  const dir = path.join(os.homedir(), 'Downloads');
  let names = [];
  try { names = fs.readdirSync(dir); } catch (e) { /* フォルダが無いだけ */ }
  const found = [];
  for (const n of names.filter(x => /^client_secret.*\.json$/i.test(x))) {
    const j = json(path.join(dir, n)) || {}, c = j.installed || j.web;
    if (!c || !c.client_id || !c.client_secret || used.includes(c.client_id)) continue;
    const back = j.installed ? HERE : (c.redirect_uris || []).find(u => /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(u));
    found.push({ id: c.client_id, secret: c.client_secret, back, time: fs.statSync(path.join(dir, n)).mtimeMs });
  }
  found.sort((a, b) => b.time - a.time);
  const old = saved.find(k => k && k.client_id && k.client_secret && k.redirect_uri);
  return found[0] || (old && { id: old.client_id, secret: old.client_secret, back: old.redirect_uri }) || null;
}

// 取れた鍵が、頼んだアカウントのものか。ちがえば理由を返す（アドレスを見る許可は取らないので、札の名前で見分ける）
function mixedUp(names, want, rows) {
  const other = rows.find(r => r !== want && r.only && names.includes(r.only));
  if (other) return `「${other.name}」のアカウントのようです`;
  const lack = [want.label, want.only].find(n => n && !names.includes(n));
  return lack ? `「${want.name}」にあるはずの札「${lack}」がありません` : '';
}

function openChrome(url) { // いつもの Chrome で開く（開けないときは、画面に出した住所を自分で開けばよい）
  if (process.platform === 'win32') spawn('cmd.exe', ['/c', 'start', 'chrome', url], { stdio: 'ignore' }).on('error', () => {});
}

async function main() {
  const rows = readList(process.argv[2]);
  const before = json(SAVE);
  const saved = Array.isArray(before) ? before : [];
  const done = new Map(); // 呼び名 → 鍵
  const save = () => {
    fs.mkdirSync(TOKENS, { recursive: true });
    fs.writeFileSync(SAVE, JSON.stringify(rows.filter(r => done.has(r.name)).map(r => done.get(r.name))));
  };

  // 前に取った分で、いまも使えるものは飛ばす
  for (const r of rows) {
    const old = saved.find(k => k && k.name === r.name);
    if (!old) continue;
    try {
      console.log(`○ ${r.name}：前の許可がまだ使えます（札「${r.label}」の未読 ${await (await mail.open(old)).unread(r.label)} 件）`);
      done.set(r.name, { ...old, label: r.label });
    } catch (e) {
      console.log(`− ${r.name}：取り直します（${reason(e)}）`);
    }
  }
  const todo = rows.filter(r => !done.has(r.name));
  if (!todo.length) {
    save();
    console.log('\n✅ 全部のアカウントが、もう使えます。');
    return;
  }

  const client = findClient(saved);
  if (!client) stop('新しい鍵のファイル（client_secret で始まる .json）が見つかりません。', 'ダウンロードフォルダに入れてから、もう一度動かしてください。');
  if (!client.back) stop('この鍵のファイルは、このパソコンで受け取る形になっていません。', 'Google の画面で、種類を「デスクトップ アプリ」にして作り直してください。');
  console.log(`\n鍵のファイルを見つけました（${client.time ? new Date(client.time).toLocaleString('ja-JP') + ' に保存したもの・' : '前に使ったもの・'}中身は画面に出しません）。`);

  const oauth2 = new google.auth.OAuth2(client.id, client.secret, client.back);
  const newState = () => crypto.randomBytes(16).toString('hex');
  let at = 0;              // いま聞いているのは todo の何番目か
  let state = newState();  // この回だけの合言葉。戻ってきたときに同じか確かめる
  let choose = false;      // 前の回でアカウントがちがったら、選ぶ画面を必ず出す
  let waiting = null;      // 許可は取れたが、まだ数えられていない鍵

  const ask = () => oauth2.generateAuthUrl({
    access_type: 'offline', scope: [SCOPE], state, login_hint: todo[at].email, prompt: choose ? 'select_account consent' : 'consent',
  });
  const { hostname, port } = new URL(client.back);
  const start = new URL('/', client.back).href;

  // 取れた鍵で数えてみて、よければ入れる。返すのは画面に出す中身 [番号, 題, 文, 2秒後に次へ進むか]
  async function accept(key, want) {
    let count, inbox, why;
    try {
      const box = await mail.open(key);
      why = mixedUp(box.names, want, rows);
      if (!why) [count, inbox] = await Promise.all([box.unread(want.label), box.unread('INBOX')]);
    } catch (e) {
      waiting = key;
      console.error(`\n❌ ${want.name}：許可は取れましたが、件数を読めませんでした：${reason(e)}`);
      return [500, '許可は取れましたが、件数を読めませんでした', `パソコンの Claude に、この画面のことを伝えてください。直したあとは <a href="/check">もう一度確かめる</a> を押します。`];
    }
    waiting = null;
    if (why) {
      choose = true;
      console.log(`\n✕ ${want.name}：ちがうアカウントのようです（${why}）。もう一度聞きます。`);
      return [400, 'ちがうアカウントのようです', `${esc(why)}。「${esc(want.name)}」は <b>${esc(want.email)}</b> です。<a href="/">もう一度選ぶ</a>`];
    }
    done.set(want.name, { name: want.name, label: want.label, ...key });
    save();
    choose = false;
    at++;
    console.log(`✅ ${done.size}/${rows.length} ${want.name}：札「${want.label}」を読めました（未読 ${count} 件。くらべる数＝受信トレイ全体の未読 ${inbox} 件）`);
    if (at < todo.length) return [200, `✅ ${esc(want.name)} の許可が取れました（${done.size}/${rows.length}）`, `次は「${esc(todo[at].name)}」です。2秒たつと、自動で次の画面が出ます。<a href="/">いま進む</a>`, true];
    console.log(`\n✅ ${rows.length}つとも許可が取れました。鍵は tokens フォルダの ${path.basename(SAVE)} に入りました（画面には出しません）。`);
    console.log('このファイルの中身は、チャットやメールには貼らないでください。');
    setTimeout(() => process.exit(0), 500);
    return [200, `✅ ${rows.length}つとも許可が取れました`, 'このタブは閉じて大丈夫です。'];
  }

  const server = http.createServer(async (req, res) => {
    const page = ([code, title, text, next]) => {
      res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8', 'Referrer-Policy': 'no-referrer', Connection: 'close' });
      res.end(`<!doctype html><meta charset="utf-8">${next ? '<meta http-equiv="refresh" content="2;url=/">' : ''}<title>${title}</title><h2>${title}</h2><p>${text}</p>`);
    };
    const again = '<a href="/">もう一度開く</a>';
    try {
      const url = new URL(req.url, client.back), q = url.searchParams;
      const want = todo[at];
      if (!want) return page([200, '✅ 全部終わっています', 'このタブは閉じて大丈夫です。']);
      if (url.pathname === '/check' && waiting) return page(await accept(waiting, want));
      if (!q.has('state')) {
        if (url.pathname !== '/') return page([404, 'このページはありません', again]);
        res.writeHead(302, { Location: ask(), Connection: 'close' }); // 入口：Google の許可の画面へ送る
        return res.end();
      }
      if (q.get('state') !== state) return page([400, 'この許可は受け取れません', again]);
      state = newState(); // 同じ合言葉は1回だけ
      if (!q.get('code')) {
        console.log(`− ${want.name}：許可は取れていません（画面で取り消した、など）。もう一度開けば、やり直せます。`);
        return page([400, '許可は取れていません', again]);
      }
      const { tokens } = await oauth2.getToken({ code: q.get('code'), redirect_uri: client.back });
      if (!(tokens.scope || SCOPE).split(' ').includes(SCOPE) || !tokens.refresh_token) {
        console.log(`✕ ${want.name}：許可が足りません。もう一度聞きます。`);
        return page([400, '許可が足りません', again]);
      }
      if (tokens.refresh_token_expires_in) { // 「テスト」のままだと、7日で切れる許可になる
        page([400, 'この許可は、数日で切れてしまいます', 'Google の画面で、アプリを「公開」にする段が残っています。パソコンの Claude に、この画面のことを伝えてください。']);
        console.error('\n❌ 期限つきの許可です。Google の画面の「対象」で「アプリを公開」を押してから、もう一度動かしてください。');
        return setTimeout(() => process.exit(1), 500);
      }
      return page(await accept({ client_id: client.id, client_secret: client.secret, refresh_token: tokens.refresh_token, redirect_uri: client.back }, want));
    } catch (e) {
      console.error('うまくいきませんでした:', reason(e));
      return page([500, 'うまくいきませんでした', again]);
    }
  });

  server.on('error', err => stop(err.code === 'EADDRINUSE'
    ? `${port}番の入口を、ほかのプログラムが使っています。それを閉じてから、もう一度動かしてください。`
    : err.message));
  server.listen(port || 80, hostname, () => { // このパソコンの中からだけ受け取る
    console.log(`\nいつもの Chrome に、許可の画面を順に出します（${todo.map(r => r.name).join(' → ')}）。`);
    console.log('1つずつ「続行」か「許可」を押してください。');
    console.log(`（画面が出ないときは、この住所を Chrome で開いてください: ${start}）`);
    openChrome(start);
  });
  setTimeout(() => stop('30分たったので止めました。もう一度動かすと、残りだけを聞きます。'), 30 * 60 * 1000).unref();
}

main().catch(err => stop(reason(err)));

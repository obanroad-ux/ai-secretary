// Google の許可を1回だけ取る道具（このパソコンで動かす）
// 使い方: node tools/setup.js
//   Google の画面で保存した鍵のファイル（client_secret で始まる .json）を、ダウンロードフォルダから自分で探して使う。
//   別の場所にあるときは: node tools/setup.js "ファイルの場所"
require('dotenv').config();
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { google } = require('googleapis');

const SCOPES = [
  'https://www.googleapis.com/auth/calendar.events',
  // メールの許可（gmail.…）は取らない：LINE にメールの中身を出さないため
  'https://www.googleapis.com/auth/tasks',
];

const REDIRECT_URI = process.env.GOOGLE_REDIRECT_URI || 'http://localhost:3000/oauth/callback';
const START_URL = new URL('/', REDIRECT_URI).href;
const TOKEN_PATH = path.join(__dirname, '../tokens/google_token.json');

function stop(...lines) {
  console.error('\n❌ ' + lines.join('\n   '));
  process.exit(1);
}

// 鍵のファイルを読む。中身は画面に出さない
function readClient(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    const c = j.web || j.installed;
    if (!c || !c.client_id || !c.client_secret) return null;
    const ready = !!j.installed || (c.redirect_uris || []).includes(REDIRECT_URI);
    return { id: c.client_id, secret: c.client_secret, ready, time: fs.statSync(file).mtimeMs };
  } catch (e) {
    return null;
  }
}

function findClient() {
  if (process.argv[2]) return readClient(process.argv[2]);
  if (process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET) {
    return { id: process.env.GOOGLE_CLIENT_ID, secret: process.env.GOOGLE_CLIENT_SECRET, ready: true };
  }
  const found = [];
  for (const dir of [path.join(os.homedir(), 'Downloads'), path.join(__dirname, '..')]) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch (e) { /* フォルダが無いだけ */ }
    for (const n of names) {
      const c = /^client_secret.*\.json$/i.test(n) && readClient(path.join(dir, n));
      if (c) found.push(c);
    }
  }
  // 戻り先の URL が入っているものを先に、同じなら新しいものを使う
  found.sort((a, b) => (b.ready - a.ready) || (b.time - a.time));
  return found[0] || null;
}

// いつもの Chrome で開く（開けないときは、画面に出した住所を自分で開けばよい）
function openChrome(url) {
  if (process.platform === 'win32') spawn('cmd.exe', ['/c', 'start', 'chrome', url], { stdio: 'ignore' }).on('error', () => {});
}

async function main() {
  const client = findClient();
  if (!client) {
    stop('Google の鍵のファイル（client_secret で始まる .json）が見つかりません。',
      'ダウンロードフォルダに入れてから、もう一度動かしてください。');
  }
  console.log('\n鍵のファイルを見つけました（中身は画面に出しません）。');
  if (!client.ready) {
    console.log('※ Google の画面で redirect_uri_mismatch と出たら、クライアントの編集画面の');
    console.log(`   「承認済みのリダイレクト URI」に ${REDIRECT_URI} を足してください。`);
  }

  const oauth2 = new google.auth.OAuth2(client.id, client.secret, REDIRECT_URI);

  // この回だけの合言葉。戻ってきたときに同じか確かめる（別の人の許可を混ぜ込まれないため）
  const state = crypto.randomBytes(16).toString('hex');
  const authUrl = oauth2.generateAuthUrl({ access_type: 'offline', scope: SCOPES, prompt: 'select_account consent', state });

  const { hostname, port, pathname } = new URL(REDIRECT_URI);

  const server = http.createServer(async (req, res) => {
    const page = (code, title, text) => {
      res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8', 'Referrer-Policy': 'no-referrer', Connection: 'close' });
      res.end(`<!doctype html><meta charset="utf-8"><title>${title}</title><h2>${title}</h2><p>${text}</p>`);
    };
    const again = `もう一度 <a href="/">${START_URL}</a> を開いてください。`;

    const url = new URL(req.url, REDIRECT_URI);
    if (url.pathname === '/') { // 入口：Google の許可の画面へ送る
      res.writeHead(302, { Location: authUrl, Connection: 'close' });
      return res.end();
    }
    if (url.pathname !== pathname) return page(404, 'このページはありません', again);
    if (url.searchParams.get('state') !== state) return page(400, 'この許可は受け取れません', again);
    if (!url.searchParams.get('code')) {
      console.log('許可は取れていません（画面で取り消した、など）。やり直すときは、もう一度開いてください。');
      return page(400, '許可は取れていません', again);
    }

    try {
      const { tokens } = await oauth2.getToken(url.searchParams.get('code'));

      // Google の画面では、許可を1つずつ外せる。足りないまま進むと、あとで動かない
      const got = tokens.scope ? tokens.scope.split(' ') : SCOPES;
      if (SCOPES.some(s => !got.includes(s)) || !tokens.refresh_token) {
        console.log('許可のチェックが足りません。予定と ToDo の両方にチェックを入れて、やり直してください。');
        return page(400, '許可のチェックが足りません', '予定（カレンダー）と ToDo の両方にチェックを入れてください。' + again);
      }

      // Render には、このファイル1つを貼るだけで済むように、鍵のファイルの分もまとめる
      fs.mkdirSync(path.dirname(TOKEN_PATH), { recursive: true });
      fs.writeFileSync(TOKEN_PATH, JSON.stringify({
        ...tokens,
        client_id: client.id,
        client_secret: client.secret,
        refresh_token_created_at: Date.now(),
      }));

      page(200, '✅ Google の許可が取れました', 'このタブは閉じて大丈夫です。');
      console.log('\n✅ Google認証が完了しました！');
      console.log('鍵は、tokens フォルダの google_token.json に入りました（画面には出しません）。');
      console.log('このファイルの中身は、チャットやメールには貼らないでください。');
      if (tokens.refresh_token_expires_in) {
        console.log('※ この許可には期限があります。Google の画面が「テスト」のままになっていないか確かめてください。');
      }
      setTimeout(() => process.exit(0), 500);
    } catch (err) {
      console.error('うまくいきませんでした:', err.message);
      page(500, 'うまくいきませんでした', again);
    }
  });

  server.on('error', err => stop(err.code === 'EADDRINUSE'
    ? `${port}番の入口を、ほかのプログラムが使っています。それを閉じてから、もう一度動かしてください。`
    : err.message));

  server.listen(port || 80, hostname, () => { // このパソコンの中からだけ受け取る
    console.log('\nいつもの Chrome に、Google の許可の画面を出します。');
    console.log('アカウントを選び、予定（カレンダー）と ToDo の両方にチェックを入れて「続行」を押してください。');
    console.log(`（画面が出ないときは、この住所を Chrome で開いてください: ${START_URL}）`);
    console.log('（許可が終わると、ここに「Google認証が完了しました」と出ます）');
    openChrome(START_URL);
  });

  setTimeout(() => stop('20分たったので止めました。もう一度動かしてください。'), 20 * 60 * 1000).unref();
}

main().catch(err => stop(err.message));

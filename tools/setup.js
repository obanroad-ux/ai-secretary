require('dotenv').config();
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { google } = require('googleapis');

const SCOPES = [
  'https://www.googleapis.com/auth/calendar.events',
  // メールの許可（gmail.…）は取らない：LINE にメールの中身を出さないため
  'https://www.googleapis.com/auth/tasks',
];

const TOKEN_PATH = path.join(__dirname, '../tokens/google_token.json');
const ENV_PATH = path.join(__dirname, '../.env');

async function main() {
  // .env の存在確認
  if (!fs.existsSync(ENV_PATH)) {
    console.error('.env ファイルが見つかりません。');
    console.error('.env.example をコピーして各値を記入してください:');
    console.error('  cp .env.example .env');
    process.exit(1);
  }

  // 必要な環境変数の確認
  const required = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'];
  const missing = required.filter(k => !process.env[k]);
  if (missing.length > 0) {
    console.error('以下の環境変数が .env に設定されていません:');
    missing.forEach(k => console.error(`  ${k}`));
    process.exit(1);
  }

  const redirectUri = process.env.GOOGLE_REDIRECT_URI || 'http://localhost:3000/oauth/callback';
  const port = new URL(redirectUri).port || 3000;

  const oauth2 = new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    redirectUri
  );

  // この回だけの合言葉。戻ってきたときに同じか確かめる（別の人の許可を混ぜ込まれないため）
  const state = crypto.randomBytes(16).toString('hex');

  const authUrl = oauth2.generateAuthUrl({
    access_type: 'offline',
    scope: SCOPES,
    prompt: 'consent',
    state,
  });

  console.log('\n以下のURLをブラウザで開いてGoogleアカウントを認証してください:\n');
  console.log(authUrl);
  console.log('\nブラウザで認証後、自動的にトークンが保存されます...\n');

  // 一時サーバーを起動してコールバックを受け取る
  await new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      try {
        const urlObj = new URL(req.url, `http://localhost:${port}`);
        if (urlObj.pathname !== '/oauth/callback') {
          res.writeHead(404);
          res.end();
          return;
        }

        if (urlObj.searchParams.get('state') !== state) {
          res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('この許可は受け取れません。node tools/setup.js からやり直してください');
          return;
        }

        const code = urlObj.searchParams.get('code');
        if (!code) {
          res.writeHead(400);
          res.end('code がありません');
          return;
        }

        const { tokens } = await oauth2.getToken(code);

        // tokensディレクトリ作成
        const tokensDir = path.join(__dirname, '../tokens');
        if (!fs.existsSync(tokensDir)) fs.mkdirSync(tokensDir);

        // refresh_token_created_at を付与して保存（7日期限チェック用）
        const tokenWithMeta = { ...tokens, refresh_token_created_at: Date.now() };
        fs.writeFileSync(TOKEN_PATH, JSON.stringify(tokenWithMeta, null, 2));

        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<h2>✅ Google認証完了。このブラウザタブを閉じてください。</h2>');

        server.close();
        resolve(tokens);
      } catch (err) {
        res.writeHead(500);
        res.end('エラー: ' + err.message);
        reject(err);
      }
    });

    server.listen(port, 'localhost', () => { // このパソコンの中からだけ受け取る
      console.log(`ローカルサーバー起動中 (port: ${port}) — ブラウザで認証してください`);
    });

    server.on('error', reject);
  });

  console.log('\n✅ Google認証が完了しました！');
  console.log('鍵は、tokens フォルダの google_token.json に入りました（画面には出しません）。');
  console.log('Render.com の環境変数 RENDER_GOOGLE_TOKEN_JSON には、このファイルをメモ帳で開き、');
  console.log('{ から } まで全部をコピーして貼り付けてください。');
  console.log('※ 中身は、チャットやメールには貼らないでください。');

  console.log('\nその後: node tools/test_line.js でLINE接続を確認してください。');
}

main().catch(err => {
  console.error('エラー:', err.message);
  process.exit(1);
});

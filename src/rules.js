// 読み取り役（AI を使わない版）。キーもお金も要らない。
// ai.js と同じ形で答えるので、dispatcher.js の読み込み先を './ai' に戻し、@anthropic-ai/sdk を入れ直せば AI 版に戻る。
// 決まった言い方だけを読む。読めないときは例を返して、何もしない（当てずっぽうで今日の予定を出さない）。
// 予定を足す前の「追加してよいですか？」は、dispatcher.js が必ず聞く。

const DAY = 86400000;
const WD = '日月火水木金土';

const ADD  = /入れて|いれて|入れとい|いれとい|追加|ついか|登録|足して|たして|加えて|作って|作成/;
const DEL  = /消して|けして|削除|消去|キャンセル|取り消|取消/;
const MOVE = /変更|変えて|かえて|ずらし|早めて|遅らせ|移動して|移動させ|移して|動かして|リスケ|延期/;
const TODO = /TODO|タスク|やること/i;
const CAL  = /予定|スケジュール|カレンダー/;

const EXAMPLES =
  '📅 見る：明日の予定／来週の予定\n' +
  '📅 足す：明日10時に歯医者を入れて\n' +
  '📅 変える：明日の歯医者を11時に変更して\n' +
  '📅 消す：明日の歯医者を消して\n' +
  '📋 見る：TODO見せて\n' +
  '📋 足す：TODOに牛乳を追加\n' +
  '📋 終えた：1番を完了（名前でも：牛乳を完了）\n' +
  '↩️ まちがえた：戻して';

const act = (action, params = {}) => ({
  actions: [{ action, params, needs_confirm: false }],
  reply: '', ambiguous: false, ambiguous_question: '',
});
const say = (reply) => ({ ...act('unknown'), reply });
const ymdOf = (t) => new Date(t).toISOString().slice(0, 10);

// 全角の数字・記号を半角に、続いた空白を1つに、「12/30(水)」の(水)を外す
const clean = (m) => String(m)
  .replace(/[！-～]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
  .replace(/今夜|今晩/g, '今日の夜').replace(/明晩/g, '明日の夜').replace(/お昼/g, '昼')
  .replace(/\([日月火水木金土](?:曜日?)?\)/g, ' ')
  .replace(/[ \t　]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim();

// ── 日にちを読む ─────────────────────────────────────────
// now は「日本時間の時計の針」を UTC とみなしたミリ秒（サーバーの時差に左右されないため）
// past＝見るとき。過ぎて間もない日（3か月くらい）は、来年ではなくその日と読む
function readDate(s, now, past = false) {
  const today = Math.floor(now / DAY) * DAY;
  const base = new Date(today);
  const y = base.getUTCFullYear(), mo = base.getUTCMonth(), dow = base.getUTCDay();
  const monday = today - ((dow + 6) % 7) * DAY;                // 今週の月曜
  const off = (c) => (WD.indexOf(c) + 6) % 7;                  // 月=0 … 日=6
  const ymd = (yy, m, d) => {                                  // 2/30 のような無い日は null
    const t = Date.UTC(yy, m, d);
    return m >= 0 && new Date(t).getUTCDate() === Number(d) ? t : null;
  };
  const near = (m, d) => {                                     // 年の無い「12/28」。過ぎた日は来年
    const t = ymd(y, m, d);
    if (past && t - today > 273 * DAY) return ymd(y - 1, m, d);                // 1月に見る「12/28」は、先月
    return t !== null && t < today && !(past && today - t <= 92 * DAY) ? ymd(y + 1, m, d) : t;
  };
  const month = (yy, m) => {                                   // その月ぜんぶ（今月なら今日から月末まで）
    const from = Math.max(today, Date.UTC(yy, m, 1));
    return [from, (Date.UTC(yy, m + 1, 1) - from) / DAY];
  };
  const DAYS = [                                               // 1日を指す言い方
    [/(\d{4})[\/年-](\d{1,2})[\/月-](\d{1,2})日?/, (m) => ymd(m[1], m[2] - 1, m[3])],
    [/来年の?(\d{1,2})[\/月](\d{1,2})(?:日|(?![\d日]))/, (m) => (m[1] > 12 ? null : ymd(y + 1, m[1] - 1, m[2]))],
    [/(\d{1,2})[\/月](\d{1,2})(?:日|(?![\d日]))/, (m) => (m[1] > 12 ? null : near(m[1] - 1, m[2]))],
    [/大晦日|大みそか|おおみそか/, () => ymd(y, 11, 31)],
    [/元日|元旦|がんたん/, () => (mo === 0 && base.getUTCDate() === 1 ? today : ymd(y + 1, 0, 1))],
    [/(今月|来月|再来月|\d{1,2}月)の?(?:月末|末日?)|月末/, (m) => {
      const n = parseInt(m[1], 10);                            // 「3月末」の3
      if (n < 1 || n > 12) return null;
      const k = n ? (n - 1 < mo ? n + 11 : n - 1) : mo + { 来月: 1, 再来月: 2 }[m[1]] || mo;
      return Date.UTC(y, k + 1, 0);
    }],
    [/(今月|来月)の?(\d{1,2})日/, (m) => ymd(y, mo + (m[1] === '来月' ? 1 : 0), m[2])],
    [/再来週の?([日月火水木金土])曜日?/, (m) => monday + (14 + off(m[1])) * DAY],
    [/来週の?([日月火水木金土])曜日?/, (m) => monday + (7 + off(m[1])) * DAY],
    [/今週の?([日月火水木金土])曜日?/, (m) => monday + off(m[1]) * DAY],
    [/(?:次の|今度の)?([日月火水木金土])曜日?/, (m) => today + (((WD.indexOf(m[1]) - dow + 7) % 7) || 7) * DAY],
    [/しあさって|明々後日|明明後日/, () => today + 3 * DAY],
    [/明後日|あさって/, () => today + 2 * DAY],
    [/明日|あした|あす(?=[のはに、\s\d午朝昼夕夜])/, () => today + DAY],
    [/今日|本日|きょう/, () => today],
    [/一昨日|おととい/, () => today - 2 * DAY],
    [/昨日|きのう/, () => today - DAY],
    [/(\d{1,2})日後/, (m) => today + m[1] * DAY],
    [/(\d{1,2})週間後/, (m) => today + 7 * m[1] * DAY],
    [/(\d{1,2})日(?!間|後)/, (m) => {
      const t = ymd(y, mo, m[1]);
      return t !== null && t < today ? ymd(y, mo + 1, m[1]) : t;              // 過ぎた日は来月
    }],
  ];
  const SPANS = [                                              // 何日分かを指す言い方
    [/来週末/, () => [monday + 12 * DAY, 2]],
    [/今週末|週末|土日/, () => [today + ((6 - dow + 7) % 7) * DAY, 2]],
    [/再来週/, () => [monday + 14 * DAY, 7]],
    [/来週/, () => [monday + 7 * DAY, 7]],
    [/今週|[1一]週間|7日間/, () => [today, 7]],
    [/再来月/, () => month(y, mo + 2)],
    [/来月/, () => month(y, mo + 1)],
    [/今月/, () => month(y, mo)],
    [/(\d{1,2})月(?!\d|分|末|号)/, (m) => (m[1] < 1 || m[1] > 12 ? [null, 1] : month(m[1] - 1 < mo ? y + 1 : y, m[1] - 1))],
  ];
  // いちばん前にある言い方を採る（同じ場所なら上に書いたほう）。1日を指す言い方があれば、そちらを優先
  const first = (rules) => rules.reduce((best, [re, fn]) => {
    const m = s.match(re);
    return m && (!best || m.index < best.m.index) ? { m, fn } : best;
  }, null);
  const one = first(DAYS), hit = one || first(SPANS);
  if (!hit) return null;
  const [t, days] = one ? [one.fn(one.m), 1] : hit.fn(hit.m);
  const tail = s.slice(hit.m.index + hit.m[0].length)
    .replace(/^ ?の?[日月火水木金土]曜日?(?=[ のには、,\d午朝昼夕夜晩]|$)/, '');   // 「1月14日 木曜」の木曜
  return {
    date: t === null ? null : ymdOf(t), days, until: /^ ?まで/.test(tail), word: hit.m[0], tail,
    rest: s.slice(0, hit.m.index) + tail.replace(/^ ?(?:までに|まで|中に|中|の|に|は|で|、|,)? ?/, ' '),
  };
}

// 見るときの日にち。「1/4から1/6」「今日から3日間」「明日からの予定」は、何日分かまで読む（読めない続き方なら bad）
function readView(s, now) {
  const d = readDate(s, now, true);
  const on = d && d.date && d.days === 1 && d.tail.match(/^ ?(?:から|~|〜|-|–|ー) ?(.*)$/);
  if (!on) return d;
  const n = on[1].match(/^(\d{1,2})(日間|週間)/), e = readDate(on[1], now, true);
  let days, rest;
  if (n) [days, rest] = [n[1] * (n[2] === '週間' ? 7 : 1), on[1].slice(n[0].length)];
  else if (e && e.date && e.days === 1 && on[1].startsWith(e.word)) [days, rest] = [(Date.parse(e.date) - Date.parse(d.date)) / DAY + 1, e.rest];
  else if (/^(?:の|は|先|$)/.test(on[1])) [days, rest] = [7, on[1]];
  else return d;
  return { ...d, days, rest, bad: days < 1 || days > 92 };
}

// ── 時刻を読む ───────────────────────────────────────────
const TIME = '(午前|午後|早朝|朝|昼|夕方|深夜|夜|晩|am|pm)?の? ?(\\d{1,2})(?::(\\d{2})|時(?!間)(?:(\\d{1,2})分|(半))?)';

function clock(pre = '', h, colon, min, half) {
  const early = !h.startsWith('0');
  h = Number(h);
  const m = half ? 30 : Number(colon || min || 0);
  if (/午前|夜|晩/.test(pre) && h === 12) return null;          // 「夜12時」「夜1時」は、どちらの日か決められない
  if (/^[夜晩]$/.test(pre) && h < 5) return null;
  if (/午後|夕方|^夜|晩|pm/i.test(pre) && h < 12) h += 12;
  else if ((!pre || pre === '昼') && early && h >= 1 && h <= 6) h += 12;   // 「3時」は午後とみなす（返事に時刻が出るので確かめられる）
  return h < 24 && m < 60 ? h * 60 + m : null;
}

function readTime(s) {
  s = s.replace(/正午/g, '12:00').replace(/(\d{1,2}時[0-5]\d)(?=[\s、にかで~〜-]|$)/g, '$1分');
  const m = s.match(new RegExp(TIME, 'i'));
  if (!m) return null;
  const start = clock(...m.slice(1, 6));
  let after = s.slice(m.index + m[0].length).replace(/^(?:ごろ|頃|ころ|くらい|ぐらい)/, '');
  let end = start === null ? null : start + 60;                 // 終わりが無ければ1時間
  const range = after.match(new RegExp('^ ?(?:から|~|〜|-|–|−|ー) ?' + TIME + '(?:まで)?', 'i'));
  const len = after.match(/^(?:から|に|で|、| )*(?:(\d{1,2})時間(半)?|(\d{1,3})分間?)/);
  if (range) {
    end = clock(...range.slice(1, 6));
    if (end !== null && !range[1] && end <= start && end + 720 < 1440) end += 720;   // 「夜7時から9時」
    after = after.slice(range[0].length);
  } else if (len && start !== null) {
    end = start + (len[3] ? Number(len[3]) : Number(len[1]) * 60 + (len[2] ? 30 : 0));
    after = after.slice(len[0].length);
  }
  after = after.replace(/^ ?(?:からの|から|に|で|は|の|、|,|~|〜|-)? ?/, ' ');
  return {
    ok: start !== null && end !== null && end > start, start, end, rest: s.slice(0, m.index) + after,
    // 予定を変えるときの手がかり：終わりも言われたか・「10時から11時」に「まで」が無いか・「8時」が夜の8時かもしれないか
    fixedEnd: !!(range || len), fromTo: !!range && !/まで/.test(range[0]), loose: !m[1] && !m[3] && /^(?:[7-9]|1[01])$/.test(m[2]),
  };
}

// ── 名前だけを残す ───────────────────────────────────────
const TAIL = '(?:おいて|といて|ください|下さい|ほしい|くれる|もらえる|お願いします|お願い|おねがい|ね|よ|[!?。、\\s])*$';
const ADD_TAIL = new RegExp(
  '(?:の?(?:予定|スケジュール))?(?:を|も|に|へ|で)? ?(?:カレンダー(?:に|へ))? ?' +
  '(?:入れて|いれて|入れといて|いれといて|追加して|追加|ついかして|ついか|登録して|登録|足して|たして|加えて|作って|作成して|作成)' + TAIL);
const TODO_WORD = /の?(?:TODO|タスク|やること)(?:リスト)?(?:の|を|に|へ|は|が|も)?/gi;
const trim = (t) => t.replace(/[「」『』【】]/g, '').replace(/^[\s、,。]+|[\s、,。]+$/g, '').replace(/ +/g, ' ');

const REPEAT = /毎(?:週|月|年|日(?!新聞)|朝|晩)|隔週|くり返し|繰り返し/;
const VAGUE = /年末|年始|年明け|お盆|連休|ゴールデンウィーク|月初|上旬|中旬|下旬|来年|いつか|そのうち|近いうち|近々/;
const ONE_DAY = 'ここで入れられるのは、時刻のある1日の予定だけです。\n終日の予定と、何日も続く予定は、カレンダーのアプリでお願いします。';

function readEvent(s, now) {
  const text = s.replace(/^(?:予定|スケジュール|カレンダー)(?:を|に|へ)? ?(?:追加|入れて|登録)(?:して)?[\s:、]+/, '');
  const d = readDate(text, now);
  const t = readTime(d ? d.rest : text);
  if (REPEAT.test(text)) return say('くり返しの予定は、ここでは入れられません。\nカレンダーのアプリでお願いします。\n\n1回だけなら：来週の火曜10時に散歩を入れて');
  if (d && d.date === null) return say('その日にちはカレンダーにありません。もう一度お願いします。');
  if ((d && d.days > 1) || (!d && VAGUE.test(text))) return say('何日の予定か分かりませんでした。\n例：来週の木曜10時に歯医者を入れて');
  const last = t && t.rest.match(/^(.*?)まで/), far = last && readDate(last[1], now);          // 「1/8の10時から1/12の15時まで」
  if (/終日|[1一]日中/.test(text) || (d && readView(text, now).days > 1) || (far && far.days === 1)) return say(ONE_DAY);
  if (!t) return say('何時からですか？\n「10時」のように、時刻だけ送ってください。\n（時刻の無い予定は、カレンダーのアプリでお願いします）');
  if (!t.ok) return say('時刻を読み取れませんでした。\n例：明日の15:00から16:00まで会議を入れて');

  const lines = t.rest.replace(ADD_TAIL, '').replace(/^\s*(?:カレンダー|スケジュール|予定)(?:に|へ|を) ?/, '')
    .split('\n').map(trim).filter(Boolean);
  const title = trim((lines[0] || '').replace(/(?:を|で)?(?:お願いします|お願い|おねがいします|おねがい)$/, '')).slice(0, 60);
  if (!title) return say('予定の名前も書いてください。\n例：明日10時に歯医者を入れて');

  const today = Math.floor(now / DAY) * DAY;
  let day = d ? Date.parse(d.date + 'T00:00:00Z') : today;
  if (!d && day + t.start * 60000 < now) day += DAY;            // 日にちが無く、もう過ぎた時刻なら明日
  if (day + t.start * 60000 < now) return say('もう過ぎた日時です。日にちを確かめて、もう一度お願いします。');
  const iso = (min) => new Date(day + min * 60000).toISOString().slice(0, 19) + '+09:00';
  return act('calendar_add', { title, start: iso(t.start), end: iso(t.end), description: lines.slice(1).join('\n') });
}

function readTodo(s, now) {
  const body = s.replace(TODO_WORD, ' ');
  if (ADD.test(s)) {
    const d = readDate(body, now);
    const due = d && d.days === 1 && d.date && d.date >= ymdOf(now) ? d.date : null;
    // 日にちを名前から外すのは「金曜までに」のときだけ（「明日の準備」はそのまま残す）
    const title = trim((due && d.until ? d.rest : body).replace(ADD_TAIL, '').replace(/^\s*(?:追加|登録|入れて)(?:して)?[\s:、]+/, ''))
      .replace(/\n+/g, ' ');
    if (!title) return say('何を足すかも書いてください。\n例：TODOに牛乳を追加');
    return act('todo_add', { title, due_date: due });
  }
  if (DEL.test(s)) return say('この形で送ってください。\n📋 終えた：1番を完了\n📋 消す：TODOの牛乳を消して');
  return act('todo_list', { filter: 'pending' });
}

// ── 予定を消す・変える ───────────────────────────────────
// ここは読むだけ。どの予定かを決めて、「はい」をもらってから動かすのは dispatcher.js の changeEvent
const DEL_END = new RegExp('(?:を|は|も|、)? ?(?:消して|けして|消しといて|けしといて|消したい|消す|(?:削除|消去|キャンセル)(?:して|したい|する|した|しました|になった|になりました)?|なし(?:になった|になりました|にして)|中止(?:して|になった|になりました)?|取り消して|取消して|取り消し|取消)(?:です)?' + TAIL);
const MOVE_END = new RegExp('(?:に|へ|で)? ?(?:(?:変更|移動|延期|リスケ)(?:して|したい|する|させて|になった|になりました|となりました)?|移して|動かして|変えて|かえて|変えたい|変える|(?:ずらし|早め|遅らせ)(?:て|たい))(?:です)?' + TAIL);
const SET_END = new RegExp('(?:に|へ) ?(?:して|したい|する|なった|なりました)(?:です)?' + TAIL);   // 「11時にして」。日にちか時刻が読めたときだけ使う
const ALL_WORD = '(?:全部|ぜんぶ|すべて|全て|まとめて)';
const ALL = new RegExp('^' + ALL_WORD + '(?:の(?:予定|スケジュール))?$|' + ALL_WORD + '$');
const WHAT_DEL = '何を消すかも書いてください。\n📅 予定：明日の歯医者を消して\n📋 TODO：TODOの牛乳を消して';
const WHAT_MOVE = 'どの予定をいつに変えるかを書いてください。\n例：明日の歯医者を11時に変更して';

// 予定の名前だけを残す（「カレンダーから歯医者の予定」→「歯医者」、「予定」だけなら空）
const nameOf = (t) => trim(trim(trim(t).replace(/^(?:カレンダー|スケジュール|予定)(?:の|から|にある|に入っている|に入れた) ?/, ''))
  .replace(/(?:を|は|が|も)$/, '').replace(/の(?:時間|時刻|日時|日にち|日程)$/, '')
  .replace(/の(?:予定|スケジュール|件|やつ)$|^(?:予定|スケジュール|カレンダー|やつ|それ|これ|あれ|さっき|さっきの|今の|いまの)$/, ''));

// 「11時」「1/14の15時から16時」のように、日にちと時刻だけの言葉を読む。ほかの言葉が混ざっていたら null
function readMoment(s, now) {
  const d = readDate(s, now), t = readTime(d ? d.rest : s);
  if ((!d && !t) || !/^[\sをはがもにへでの、,。]*$/.test((t || d).rest)) return null;
  if (d && d.date === null) return { ask: 'その日にちはカレンダーにありません。もう一度お願いします。' };
  if (d && d.days > 1) return { ask: '何日にするかを書いてください。\n例：明日の歯医者を1/14の15時に変更して' };
  if (t && !t.ok) return { ask: '時刻を読み取れませんでした。\n例：明日の歯医者を15時に変更して' };
  const [, wd, dom] = (d && d.word.match(/^(?:([日月火水木金土])曜日?|(\d{1,2})日)$/)) || [];   // 「火曜」「20日」だけなら、変える予定の週・月で数える
  return {
    date: d ? d.date : null, wd: wd ? WD.indexOf(wd) : null, dom: dom ? Number(dom) : null,
    start: t ? t.start : null, end: t && t.fixedEnd ? t.end : null, fromTo: !!t && t.fromTo, loose: !!t && t.loose,
  };
}

// 消す・変えるの頼みなら { op, date, days, time, name, full, onlyEvent, to }、足りなければ { ask }、ちがう話なら null
function readChange(message) {
  const s = clean(message).replace(/\n/g, ' '), now = Date.now() + 9 * 3600000;
  if (s.length > 100 || TODO.test(s) || /[①-⑩]|🔴|🟡|🟢/u.test(s)) return null;   // TODO の話は、いままでの読み方へ
  const end = [DEL_END, MOVE_END, SET_END].find((re) => re.test(s));
  if (!end) return null;
  const op = end === DEL_END ? 'delete' : 'update';
  let body = s.replace(end, ''), to = null;
  if (op === 'delete' && ALL.test(trim(body))) return { ask: 'まとめて消すことはできません。1件ずつお願いします。\n例：明日の歯医者を消して' };
  if (op === 'update') {
    // 「どの予定を」と「いつに」に分ける。右側が日にちと時刻だけになる、いちばん左の切れ目
    for (let i = 0; i < body.length && !to; i++) {
      to = readMoment(body.slice(i), now);
      if (to) body = body.slice(0, i);
    }
    if (end === SET_END && (!to || !trim(body))) return null;                     // 「完了にして」など
    if (to && to.ask) return to;
  }
  const d = readDate(body, now), t = readTime(d ? d.rest : body);
  if (d && d.date === null) return { ask: 'その日にちはカレンダーにありません。もう一度お願いします。' };
  if (/メール/.test(body) && !d && !t && !CAL.test(body)) return null;            // 「メールを消して」は案内だけ
  const name = nameOf((t || d || { rest: body }).rest), time = t && t.ok ? t.start : null;
  if (!name && !d && time === null) return { ask: op === 'delete' ? WHAT_DEL : WHAT_MOVE };
  return {
    op, date: d ? d.date : null, days: d ? d.days : 0, time, name, full: nameOf(body), to,
    onlyEvent: /カレンダー|(?:予定|スケジュール)[をはがも]?$|^(?:予定|スケジュール)(?:の|から|に)/.test(trim(body)),
  };
}

// 「いつに変えますか？」への返事（「11時」「1/14の15時にして」）
const readWhen = (message) => readMoment(
  clean(message).replace(MOVE_END, '').replace(new RegExp('(?:に|で|から)? ?(?:して|です)?' + TAIL), ''), Date.now() + 9 * 3600000);

// ── TODO を終える・消す・戻す ─────────────────────────────
// ここは読むだけ。どの用事かを決めて動かすのは、dispatcher.js の changeTodo
const EMOJI = /\p{Extended_Pictographic}|\uFE0F|\u200D|[\u{1F3FB}-\u{1F3FF}]/gu;
const END = '(?:おいて|といて|ください|下さい|ほしい|くれる|もらえる|お願いします|お願い|おねがい|です|ね|よ|ー|っ|[!?。、~〜…♪\\s])*$';
const DONE_END = new RegExp('(?:は|を|が|も)? ?(?:もう|やっと|(?:無事|ぶじ)に?)? ?(?:(?:完了|終了)(?:に|と)?(?:しました|した|して|します)?|' +
  '(?:終わ|おわ)(?:った|りました|り(?:に(?:しました|した|して|します))?)|終え(?:た|ました)|済み|(?:済|す)(?:んだ|みました)|' +
  '(?:でき|出来)(?:た|ました)|やった|やりました|片(?:付|づ)(?:いた|きました|けた|けました)|done)' + END, 'i');
const UNDO_END = new RegExp('(?:を|は|も)? ?(?:やっぱり?)? ?(?:(?:元に|もとに|一覧に|まだに)? ?(?:戻して|もどして)|の?完了を(?:取り消して|取消して|やめて)|まだ(?:だった|でした))' + END);
const UNDO_WORDS = /(?:間違|まちが)(?:えた|えました|えちゃった|い)|(?:元に|もとに)?(?:戻して|もどして)|取り消して|取消して|取り消し|取消|(?:今の|いまの|さっきの|やっぱり?|それ)は?(?:なし|無し)(?:で|にして)?/g;
const UNDO_FILL = /あ+っ?|ごめん(?:なさい|ね)?|すみません|やっぱり?|さっきの?|今の|いまの|それ|これ|ください|下さい|お願い(?:します)?|でした|だった|です|[はをもねよー!?。、~〜…\s]/g;
const STATE = /未?完了|未了|終了|終わ|おわ|終え|済|できた|できて|やった|やって|いつまで|期限|done/i;
const NOT_YET = /(?:まだ|未)(?:完了|了|終|おわ|済|でき|やって|だ|です|$)|(?:完了|終了|終わ|おわ|終え|済|でき|やっ)[^、。]{0,8}(?:ない|ません|なかった)/;
const ASKING = /[?]\s*$|(?:か|かな|かしら|かも|っけ)[。!~〜ー\s]*$/;
const PAST = /(?:た|[んい]だ)(?:よ|ね|わ|んだ|から|ので|[!。、~〜ー…\s])*$/;
const HOW_DONE = 'どの用事かも書いてください。\n・番号で：「TODO見せて」のあとに「1番を完了」\n・名前で：「牛乳を完了」';
const HOW_UNDO = 'TODOは「戻して」か「牛乳を戻して」で戻せます。\n消した予定は、30日以内ならパソコンの Google カレンダーの「ゴミ箱」から戻せます。';

// 番号だけの言葉：「1番」「①」「1と3」「2を消して」→ [1] [1] [1, 3] [2]。ほかの言葉が混ざっていたら null
function readNums(text) {
  const t = clean(String(text).normalize('NFKC').replace(EMOJI, '')).replace(DONE_END, '').replace(DEL_END, '')
    .replace(/(?:の(?:用事|やつ|ほう|方)?|[をはがもでに]|です|お願い(?:します)?|[。、!\s])*$/, '');
  const ok = /^\d{1,2}(?:番目|番|つ目|個目|\.)?(?:(?: ?(?:と|、|,|・|&) ?| )\d{1,2}(?:番目|番|つ目|個目)?)*$/.test(t);
  return ok ? [...new Set(t.match(/\d{1,2}/g).map(Number))] : null;
}

// 用事の名前だけを残す（一覧から写した「1. 」「（12/28まで）」も外す）
const todoName = (t) => trim(t.replace(TODO_WORD, ' ').replace(/^ *\d{1,2}\. /, '')
  .replace(/\((?:期限: ?)?\d{1,2}\/\d{1,2}(?:まで)?\)/g, ' ').replace(/\[[高中低]\]/g, ' '))
  .replace(/(?:って|[をはがもの])$/, '').replace(/^(?:それ|これ|あれ|さっきの|今の|いまの)$/, '').trim();

// { op: 'done'|'delete'|'undo', name か nums }＝頼み／{ op: 'status', name }＝聞いているだけ・まだ／
// { op: 'said', name }＝「書類を送った」のような話（用事に当たるときだけ、本人に聞く）／{ ask }＝足りない／null＝ちがう話
function readTodoChange(message) {
  const s = clean(String(message).replace(EMOJI, '')).replace(/\n/g, ' '), now = Date.now() + 9 * 3600000;
  if (!s || s.length > 100) return null;
  const which = (op, body, ask) => {
    const name = todoName(body), nums = readNums(name);
    if (nums && nums.length > 1 && op === 'delete') return { ask: '消すのは1件ずつお願いします。\n例：2番を消して' };
    if (nums) return { op, nums };
    if (/^(?:全部|ぜんぶ|すべて|全て|まとめて|両方)(?:の(?:用事|もの|やつ))?$/.test(name)) {
      return { ask: `まとめて${op === 'delete' ? '消す' : '終わりにする'}ことはできません。1件ずつお願いします。\n例：1番を${op === 'delete' ? '消して' : '完了'}` };
    }
    const one = name.replace(/[はをも]? ?(?:全部|ぜんぶ|すべて|全て)$/, '');
    return one ? { op, name: one } : { ask };
  };

  // 戻す
  const left = s.replace(UNDO_WORDS, '');
  if (left !== s && !left.replace(UNDO_FILL, '')) return { op: 'undo' };
  if (/(?:戻|もど)せ(?:る|ます)/.test(s) && !CAL.test(s.replace(/カレンダーのゴミ箱/, ''))) return { ask: HOW_UNDO };
  if (UNDO_END.test(s)) {
    const body = s.replace(UNDO_END, '');
    if (CAL.test(body)) return { ask: HOW_UNDO };
    return readTime(body) ? null : which('undo', body, HOW_UNDO);              // 「歯医者を10時に戻して」は、ちがう話
  }
  if (CAL.test(s)) return null;                                               // 「予定」の話は、いままでの読み方へ

  // 聞いているだけ・まだ終わっていない（何も変えない）
  const asked = ASKING.test(s) && !/(?:くれる|もらえる|くれます(?:か)?|もらえます(?:か)?)[?\s]*$/.test(s);
  if (asked ? STATE.test(s) || /た(?:の|ん)?(?:です)?(?:か|かな|っけ)?[?\s]*$/.test(s) : NOT_YET.test(s)) {
    const at = s.search(STATE);
    return { op: 'status', name: todoName((at < 0 ? s : s.slice(0, at)).replace(/(?:もう|まだ|ちゃんと|\s)+$/, '')) };
  }

  if (DONE_END.test(s)) {
    const body = s.replace(DONE_END, ''), d = readDate(body, now);
    if (d && readTime(d.rest)) return null;                                   // 「12/30 14時 工事完了」は予定
    return which('done', body, HOW_DONE);
  }
  if (DEL_END.test(s) && (TODO.test(s) || readNums(s))) return which('delete', s.replace(DEL_END, ''), '何を消すかも書いてください。\n例：TODOの牛乳を消して');
  if (PAST.test(s) && !/(?:だった|でした|なった|なりました|かった)[^一-龠]*$|まだ|ません/.test(s) &&
    ![TODO, ADD, DEL, MOVE].some((re) => re.test(s))) return { op: 'said', name: s };
  return null;
}

async function parseIntent(message, context = {}) {
  const s = clean(message);
  const now = Date.now() + 9 * 3600000;

  if (/^(?:使い方|ヘルプ|help|できること|何ができる).{0,8}$/i.test(s)) return say('この形で送ってください。\n\n' + EXAMPLES);
  if (TODO.test(s)) return readTodo(s, now);

  const d = readDate(s, now);
  const t = readTime(d ? d.rest : s);

  // 「明日歯医者を入れて」→「何時からですか？」→「10時」のように、足りない分だけ送られたとき
  if (t && /^(?:です|から|で|に|お願い(?:します)?|[\s。、])*$/.test(t.rest)) {
    const prev = clean(((context.recentMessages || []).filter((m) => m.role === 'user').pop() || {}).content || '');
    if (ADD.test(prev) && !TODO.test(prev) && !readTime(prev)) {
      const pd = readDate(prev, now);
      if (d ? !pd : pd && pd.days === 1) return readEvent(s + ' ' + prev, now);
    }
  }

  if (ADD.test(s) && (d || t)) return readEvent(s, now);
  if (ADD.test(s)) return say('いつの予定ですか？\n・予定なら：「明日10時」のように送ってください\n・TODOなら：TODOに牛乳を追加');
  if (DEL.test(s) || MOVE.test(s)) {
    if (/メール/.test(s)) return act('gmail_list');
    return say('この形で送ってください。\n📅 変える：明日の歯医者を11時に変更して\n📅 消す：明日の歯医者を消して\n📋 TODOを消す：TODOの牛乳を消して');
  }

  const v = readView(s, now);
  if (v && v.date === null) return say('その日にちはカレンダーにありません。もう一度お願いします。');
  if (v && v.days === 1 && /空いて|あいて|空き|ひま|暇/.test(s)) return act('calendar_check', { date: v.date });
  const asks = /[?]\s*$|教えて|見せて|確認|ある|あった|空い|あいて|どんな|何/.test(s);
  if (v && (CAL.test(s) || asks || /^[はのを、。\s]*$/.test(v.rest))) {
    if (v.bad) return say('いつからいつまでかを読み取れませんでした。\n例：1/4から1/6の予定');
    return act('calendar_list', { date: v.date, range_days: v.days });
  }
  if (CAL.test(s)) {
    // 日にちが無いとき、知らない言葉が残っていたら（歯医者の予定／年末の予定）、今日の予定を出さずに聞き返す
    const rest = s.replace(/予定|スケジュール|カレンダー|教えて|見せて|出して|確認|チェック|表示|一覧|して|ください|下さい|お願い|します|どう|何|なに|ある|あった|入って|残り|これから|あと|まだ|午前|午後|朝|昼|夕方|夜|[のをはがにかっているですねよ!?。、\s]/g, '');
    if (rest) return say('日にちで聞いてください。\n例：明日の予定／1/14の予定／来月の予定');
    return act('calendar_list', { date: ymdOf(now), range_days: 1 });
  }
  if (d && t) return readEvent(s, now);                         // 「12/30 14時 美容院」（足してよいかは必ず聞く）
  if (d && d.days === 1 && v.days > 1) return say(ONE_DAY);     // 「8日から12日まで旅行」

  if (/ブリーフィング|^(?:今日の|朝の)?まとめ/.test(s)) return act('briefing');
  if (/メール/.test(s)) return act('gmail_list');               // dispatcher.js が「止めています」と返す
  if (/^(?:ありがとう|助かっ|助かり)/.test(s)) return say('どういたしまして。');
  return say('すみません、読み取れませんでした。\nこの形で送ってください。\n\n' + EXAMPLES);
}

async function generateReply() { throw new Error('この機能は止めています'); }

module.exports = { parseIntent, generateReply, readChange, readWhen, readTodoChange, readNums, noAi: true };

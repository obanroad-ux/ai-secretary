require('dotenv').config();
const { google } = require('googleapis');
const { getAuthClient } = require('./lib/google_auth');
const logger = require('./lib/logger');

async function getTasks() {
  const auth = await getAuthClient();
  return google.tasks({ version: 'v1', auth });
}

// Google Tasksのnotesフィールドに優先度を保存するためのヘルパー
function encodePriority(priority) {
  return `priority:${priority || 'normal'}`;
}
function decodePriority(notes) {
  const m = (notes || '').match(/priority:(high|normal|low)/);
  return m ? m[1] : 'normal';
}

// Google Tasks の日付形式: RFC3339（due は "YYYY-MM-DDT00:00:00.000Z"）
// ※ JST midnight を UTC に変換すると日付が1日ずれるため、
//    意図した日付を UTC midnight で送信することで日付を正確に保持する
function dueDateToRfc(dateStr) {
  if (!dateStr) return undefined;
  return `${dateStr}T00:00:00.000Z`; // midnight UTC = 日付が正確に保持される
}
function rfcToDueDate(rfc) {
  if (!rfc) return null;
  // Google Tasks は due を "YYYY-MM-DDT00:00:00.000Z" で返す
  // midnight UTC の場合、スライスするだけで正確な日付が取れる
  return rfc.slice(0, 10);
}

async function add(title, dueDate = null, priority = 'normal') {
  try {
    const tasks = await getTasks();
    const body = {
      title,
      notes: encodePriority(priority),
      status: 'needsAction',
    };
    if (dueDate) body.due = dueDateToRfc(dueDate);

    const res = await tasks.tasks.insert({ tasklist: '@default', requestBody: body });
    return {
      id: res?.data?.id,
      title: res?.data?.title,
      due_date: rfcToDueDate(res?.data?.due),
      priority,
      completed: false,
    };
  } catch (e) {
    logger.error('todo', 'add失敗', { error: e.message });
    throw e;
  }
}

async function list(filter = 'pending') {
  try {
    const tasks = await getTasks();
    const params = {
      tasklist: '@default',
      maxResults: 100,
      showCompleted: filter === 'all' || filter === 'completed',
      showHidden: filter === 'all' || filter === 'completed',
    };
    if (filter === 'completed') params.completedMin = new Date(Date.now() - 30 * 86400000).toISOString(); // 終わった物は30日前まで
    if (filter === 'today') {
      const todayEnd = new Date();
      todayEnd.setHours(23, 59, 59, 999);
      params.dueMax = todayEnd.toISOString();
    }

    const res = await tasks.tasks.list(params);
    const items = (res?.data?.items || []).filter(t => {
      if (filter === 'pending') return t.status !== 'completed';
      if (filter === 'completed') return t.status === 'completed';
      if (filter === 'today') {
        const due = rfcToDueDate(t.due);
        const todayStr = new Date().toLocaleDateString('ja-JP', {
          timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit'
        }).replace(/\//g, '-');
        return t.status !== 'completed' && due === todayStr;
      }
      return true;
    });

    // 名前の空いた ToDo は、どんな言葉にも当たってしまう（別の用事を完了にする）ので、相手にしない
    return items.filter(t => (t.title || '').trim()).map(t => ({
      id: t.id,
      title: t.title,
      due_date: rfcToDueDate(t.due),
      priority: decodePriority(t.notes),
      completed: t.status === 'completed',
    })).sort((x, y) => (x.due_date || '9999').localeCompare(y.due_date || '9999')); // 期限の近い順（期限なしは後ろ）。Google は「最後にさわった順」で返すため
  } catch (e) {
    logger.error('todo', 'list失敗', { error: e.message });
    throw e;
  }
}

// 終わりにする・まだに戻す・消す。できなかったときは例外にする（「✅」と返してしまわないように）
async function change(what, id, work) {
  try {
    await work((await getTasks()).tasks, { tasklist: '@default', task: id });
    return { success: true };
  } catch (e) {
    logger.warn('todo', `${what}失敗`, { id, error: e.message });
    throw e;
  }
}
const complete = (id) => change('complete', id, (tasks, at) => tasks.patch({ ...at, requestBody: { status: 'completed' } }));
const reopen = (id) => change('reopen', id, (tasks, at) => tasks.patch({ ...at, requestBody: { status: 'needsAction', completed: null } }));
const deleteTodo = (id) => change('delete', id, (tasks, at) => tasks.delete(at));

async function getTodayDue() {
  return list('today');
}

// 「牛乳（1/5まで）」
const line = (t) => t.title + (t.due_date ? `（${Number(t.due_date.slice(5, 7))}/${Number(t.due_date.slice(8, 10))}まで）` : '');

async function formatList(todosOrPromise) {
  try {
    const todos = Array.isArray(todosOrPromise) ? todosOrPromise : await todosOrPromise;
    if (!todos || todos.length === 0) return '📋 TODOはありません';

    const lines = [`📋 TODO（${todos.length}件）`, '━━━━━━━━━━'];
    todos.forEach((t, i) => lines.push(`${i + 1}. ${line(t)}`));
    return lines.join('\n');
  } catch (e) {
    logger.error('todo', 'formatList失敗', { error: e.message });
    return '📋 TODO一覧の整形に失敗しました';
  }
}

// ── 番号で探す ───────────────────────────────────────────
// 番号は、最後に見せた一覧（TODO見せて・朝のお知らせ・「どれですか？」）のもの。用事が増えたり減ったりしても、番号の指す物は変わらない
let shown = { items: [], at: 0 };
const remember = (items) => { shown = { items, at: Date.now() }; };

// 番号の用事を { todo } で、決められないときは理由を { ask } で返す。pending＝いま残っている用事（戻すときは null）
function byNumber(n, pending) {
  const want = shown.items[n - 1];
  if (!shown.items.length || Date.now() - shown.at > 24 * 3600000) return { ask: '番号の一覧が古いか、まだ出していません。\n「TODO見せて」と送ってから、番号を送ってください。' };
  if (!want) return { ask: `${n}番はありません。\n「TODO見せて」で番号を確かめてください。` };
  const todo = pending ? pending.find(t => t.id === want.id) : want;
  return todo ? { todo } : { ask: `${n}番の「${want.title}」は、もう残っていません。\n「TODO見せて」で、いまの一覧を出せます。` };
}

// ── 言葉で探す ───────────────────────────────────────────
// 全角と半角・大文字と小文字・かっこや記号・空白のちがいは、無いものとして比べる
const flat = (s) => String(s).normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const bone = (s) => flat(s).replace(/[ぁ-ゖ]/g, '');                      // ひらがな（助詞や送りがな）を外した形
const words = (s) => String(s).normalize('NFKC').toLowerCase().match(/\p{Script=Han}+|[\p{Script=Katakana}ー]+|[a-z]+|\d+/gu) || [];

// いちばん長く続けて同じところの字数
function common(a, b) {
  let best = 0, row = [];
  for (const x of a) {
    const next = [];
    [...b].forEach((y, j) => { if (x === y) best = Math.max(best, next[j] = (row[j - 1] || 0) + 1); });
    row = next;
  }
  return best;
}

// sure＝言われた言葉が全部入っている用事／maybe＝sure が無いときの、近い用事（かならず本人に聞く）
function match(list, phrase) {
  const key = flat(phrase), ws = words(phrase), core = ws.join('');
  const all = list.map(t => ({ t, f: flat(t.title), b: bone(t.title) })).filter(x => x.f);
  const pick = (test) => all.filter(test).map(x => x.t);
  const holds = (x) => core && ws.every(w => x.f.includes(w) || x.b.includes(w));
  let sure = [];
  if (key.length > 1) sure = pick(x => x.f === key);
  if (key.length > 1 && !sure.length) sure = pick(x => x.f.includes(key));
  if (core.length > 1 && !sure.length) sure = pick(holds);
  if (sure.length) return { sure, maybe: [] };
  const soft = (b) => b.replace(/\d/g, ''), mine = soft(bone(phrase));      // 数字だけが合っても、近いとは言わない
  const score = new Map(all.map(x => [x, common(mine, soft(x.b))])), best = Math.max(0, ...score.values());
  return { sure, maybe: best > 1 ? pick(x => score.get(x) === best) : core.length === 1 ? pick(holds) : [] };
}

// キーワードでTODOを検索してメモ（notes）を更新する
async function addNote(keyword, note) {
  try {
    const tasks = await getTasks();
    const allPending = await list('pending');
    const target = keyword
      ? allPending.find(t =>
          t.title.includes(keyword) ||
          keyword.includes(t.title.replace(/^【[^】]*】/, '').trim())
        )
      : null;
    if (!target) return null;
    // 優先度プレフィックスを維持しつつメモを追記
    const priorityPrefix = encodePriority(target.priority || 'normal');
    const newNotes = `${priorityPrefix}\n📝 ${note}`;
    await tasks.tasks.patch({
      tasklist: '@default',
      task: target.id,
      requestBody: { notes: newNotes },
    });
    return target;
  } catch (e) {
    logger.error('todo', 'addNote失敗', { error: e.message });
    throw e;
  }
}

// キーワードでTODOを検索して完了にする
async function completeByKeyword(keyword) {
  try {
    const tasks = await getTasks();
    const allPending = await list('pending');
    const target = keyword
      ? allPending.find(t =>
          t.title.includes(keyword) ||
          keyword.includes(t.title.replace(/^【[^】]*】/, '').trim())
        )
      : null;
    if (!target) return null;
    await tasks.tasks.patch({
      tasklist: '@default',
      task: target.id,
      requestBody: { status: 'completed' },
    });
    return target;
  } catch (e) {
    logger.error('todo', 'completeByKeyword失敗', { error: e.message });
    throw e;
  }
}

module.exports = { add, list, complete, reopen, completeByKeyword, addNote, delete: deleteTodo, getTodayDue, formatList, line, remember, byNumber, match };

// ZIPの振り分け：ZIPの読み込み（UTF-8 / Shift_JIS のファイル名、圧縮・無圧縮）、フォルダ構成の読み込み、
//               DMでZIPを送る → 展開 → Geminiで判定 → 振り分け案 → 配置先を選ぶ → Driveへ配置・CHANGELOG
const assert = require('assert');
const zlib = require('zlib');
const { makeEnv, checkBlocks } = require('./harness');
const env = makeEnv(process.argv[2]);
const { ctx, run, slackCalls } = env;
let failures = 0;
const step = (name, fn) => { try { fn(); console.log('✓', name); } catch (e) { failures++; console.log('✗', name, '\n   ', e.stack.split('\n').slice(0, 4).join('\n    ')); } };

/* ── テスト用のZIPを組み立てる ── */
function mkZip(entries) {
  const locals = [], centrals = [];
  let offset = 0;
  entries.forEach(e => {
    const name = e.nameBytes || Buffer.from(e.name, 'utf8');
    const flag = e.utf8 === false ? 0 : 0x800;
    const raw = Buffer.from(e.data || '');
    const method = e.store ? 0 : 8;
    const comp = method ? zlib.deflateRawSync(raw) : raw;
    const crc = zlib.crc32(raw);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(flag, 6); lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(raw.length, 22); lh.writeUInt16LE(name.length, 26);
    locals.push(lh, name, comp);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(flag, 8); ch.writeUInt16LE(method, 10);
    ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(raw.length, 24); ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(offset, 42);
    centrals.push(ch, name);
    offset += 30 + name.length + comp.length;
  });
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}
const sjis = s => { // Shift_JIS（テストで使う文字だけの簡易変換表）
  const table = { '議': [0x8b, 0x63], '事': [0x8e, 0x96], '録': [0x98, 0x5e], 'メ': [0x83, 0x81], 'モ': [0x83, 0x82] };
  return Buffer.from([].concat(...[...s].map(c => table[c] || [c.charCodeAt(0)])));
};
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 1, 2, 3, 250, 251, 252]);

const zipBuf = mkZip([
  { name: '案件資料/要件定義書_v1.md', data: '# 要件定義書\n会員登録の要件。' },
  { name: '案件資料/web/package.json', data: '{"name":"web"}' },
  { name: '案件資料/web/src/App.tsx', data: 'export const App = () => null;' },
  { name: '案件資料/api/pom.xml', data: '<project/>' },
  { name: '案件資料/api/src/Main.java', data: 'class Main {}' },
  { name: '案件資料/docker-compose.yml', data: 'services: {}' },
  { name: '案件資料/logo.png', data: png, store: true },
  { name: '案件資料/README.md', data: '# 案件資料' },
  { name: '案件資料/tmp/作業中.txt', data: 'wip' },
  { name: '案件資料/__MACOSX/._logo.png', data: 'junk' },
]);
// Windowsで作ったZIP（ファイル名がShift_JISでUTF-8フラグなし）を別に用意
const sjisZip = mkZip([
  { nameBytes: Buffer.concat([sjis('議事録'), Buffer.from('_1201.txt')]), utf8: false, data: '打合せ' },
  { nameBytes: Buffer.concat([sjis('メモ'), Buffer.from('.txt')]), utf8: false, data: 'あとで' },
  { name: 'dir/', data: '', store: true },
]);

const loadZip = (buf) => run(`JSON.stringify(zipEntries_(${JSON.stringify(Array.from(buf).map(b => (b > 127 ? b - 256 : b)))}).map(e => ({ name: e.name, size: e.size, isDir: e.isDir, method: e.method })))`);

step('ZIPの読み込み：UTF-8のファイル名・圧縮/無圧縮', () => {
  const es = JSON.parse(loadZip(zipBuf));
  assert.deepStrictEqual(es.map(e => e.name).slice(0, 2), ['案件資料/要件定義書_v1.md', '案件資料/web/package.json']);
  const pngE = es.find(e => /logo\.png$/.test(e.name));
  assert.strictEqual(pngE.method, 0);
  // 実際に展開して中身が一致するか
  const out = JSON.parse(run(`(function(){ const b = ${JSON.stringify(Array.from(zipBuf).map(b => (b > 127 ? b - 256 : b)))}; const es = zipEntries_(b);
    return JSON.stringify(es.map(e => zipExtract_(b, e).getBytes().map(x => x & 255))); })()`));
  assert.strictEqual(Buffer.from(out[0]).toString('utf8'), '# 要件定義書\n会員登録の要件。');
  assert.deepStrictEqual(Buffer.from(out[es.indexOf(pngE)]), png);
});

step('ZIPの読み込み：Windows（Shift_JIS）のファイル名が文字化けしない', () => {
  const es = JSON.parse(loadZip(sjisZip));
  assert.deepStrictEqual(es.map(e => e.name), ['議事録_1201.txt', 'メモ.txt', 'dir/']);
  assert.ok(es[2].isDir);
});

step('フォルダ構成（ツリー表記）の読み込み', () => {
  const t = JSON.parse(run('JSON.stringify(parseFolderTree_(DEFAULT_FOLDER_TREE))'));
  assert.strictEqual(t.folders.length, 24);
  assert.deepStrictEqual(t.folders.slice(0, 3), [{ path: '01_docs', desc: 'ドキュメント全般' }, { path: '01_docs/requirements', desc: '要件定義・仕様' }, { path: '01_docs/design', desc: '設計書（基本/詳細・構成図など）' }]);
  assert.ok(t.folders.some(f => f.path === '02_src/frontend' && f.desc === ''));
  assert.deepStrictEqual(t.rootFiles.map(r => r.name), ['README.md', 'CHANGELOG.md']);
  // _folders.md（コードブロック＋振り分けのルール、字下げ2文字でも可）
  const md = '# 構成\n\n説明文\n\n```\nroot/\n  docs/  # 文書\n    spec/  # 仕様\n  src/\n```\n\n## 振り分けのルール\n\n- 見積書は docs に置く\n<!-- コメントは渡さない -->\n';
  const t2 = JSON.parse(run(`JSON.stringify(parseFolderTree_(${JSON.stringify(md)}))`));
  assert.deepStrictEqual(t2.folders.map(f => f.path), ['docs', 'docs/spec', 'src']);
  assert.strictEqual(t2.notes, '- 見積書は docs に置く');
});

/* ── 通しの流れ ── */
env.props.script.SLACK_BOT_TOKEN = 'dummy-slack-bot-token';
env.props.script.SLACK_VERIFICATION_TOKEN = 'dummy-verification-token';
env.props.script.GEMINI_API_KEY = 'dummy-gemini-key';
const src = env.folder('src');
const proj = env.folder('案件A', src.getId());
env.file(proj.getId(), 'README.md', '# 既存のREADME'); // 同じ名前のファイル → 別名で保存されるはず

const llmLog = [];
ctx.__llm = req => {
  llmLog.push(req);
  return {
    text: JSON.stringify({
      moves: [
        { from: '要件定義書_v1.md', to: '01_docs/requirements', reason: '要件定義' },
        { from: 'web/', to: '02_src/frontend', reason: 'React' },
        { from: 'api/', to: '02_src/backend', reason: 'Java' },
        { from: 'docker-compose.yml', to: '04_infra/docker', reason: 'コンテナ定義' },
        { from: 'logo.png', to: '06_assets', reason: '画像' },
        { from: 'README.md', to: '', reason: '概要' },
        { from: 'tmp/作業中.txt', to: '99_bad', reason: '構成にない' },
      ],
      unsure: [],
    }), references: [],
  };
};
run('LLM.call = req => __llm(req);');
ctx.__slackHook = (method, params) => {
  if (method === 'files.info') return { ok: true, file: { id: params.file, name: '案件資料.zip', size: zipBuf.length, url_private_download: 'https://files.slack.com/dl/' + params.file } };
};
ctx.__fetch = (url) => {
  if (/files\.slack\.com\/dl\//.test(url)) return { getResponseCode: () => 200, getContentText: () => '', getAllHeaders: () => ({}), getBlob: () => env.mkBlob(zipBuf) };
  return { getResponseCode: () => 200, getContentText: () => '{}', getAllHeaders: () => ({}), getBlob: () => env.mkBlob('') };
};
const post = body => run(`doPost(${JSON.stringify({ postData: { contents: JSON.stringify(body) }, parameter: {} })})`);
const interact = payload => run(`doPost(${JSON.stringify({ parameter: { payload: JSON.stringify(Object.assign({ token: 'dummy-verification-token', team: { id: 'T1' }, user: { id: 'U1' } }, payload)) } })})`);
const lastCall = (method, pred) => slackCalls.filter(c => c.method === method && (!pred || pred(c))).slice(-1)[0];

let project;
step('準備：案件を登録（ソース置き場＝Drive）', () => {
  project = JSON.parse(run(`JSON.stringify(Registry.create({ name: '案件A', sources: [{ id: 'l00000001', type: 'drive', conf: { folderId: '${src.getId()}' }, label: 'src', status: 'ok' }], outputSourceId: 'l00000001' }))`));
});

let job;
step('DMでZIPを送る → 展開 → Geminiが判定 → 振り分け案（添付の一覧つき）', () => {
  const before = slackCalls.length;
  post({ type: 'event_callback', token: 'dummy-verification-token', team_id: 'T1', event_id: 'Z1', event: { type: 'message', subtype: 'file_share', channel_type: 'im', user: 'U1', channel: 'D1', ts: '1.1', text: '', files: [{ id: 'FZIP', name: '案件資料.zip', filetype: 'zip', size: zipBuf.length }] } });
  env.runWorker();
  const jobs = JSON.parse(run(`JSON.stringify(Jobs.load(Registry.list()[0], ${JSON.stringify(Object.keys(env.drive.items).filter(k => /^job_/.test(env.drive.items[k].name)).pop())}))`));
  job = jobs;
  assert.strictEqual(job.step, 'await_zip', job.lastError);
  assert.strictEqual(job.zip.root, '案件資料/');
  assert.strictEqual(job.zip.entries.length, 9, '__MACOSX は除く');
  const items = Object.fromEntries(job.zip.items.map(x => [x.path, x.dest]));
  assert.strictEqual(items['web/src/App.tsx'], '02_src/frontend/src/App.tsx', 'フォルダ単位は中の階層を保つ');
  assert.strictEqual(items['api/pom.xml'], '02_src/backend/pom.xml');
  assert.strictEqual(items['要件定義書_v1.md'], '01_docs/requirements/要件定義書_v1.md');
  assert.strictEqual(items['README.md'], 'README.md');
  assert.strictEqual(items['tmp/作業中.txt'], null, '構成にない振り分け先は要確認');
  // Geminiには冒頭も渡す
  assert.ok(/会員登録の要件/.test(llmLog[0].messages[0].content));
  assert.ok(/01_docs\/requirements：要件定義・仕様/.test(llmLog[0].system));
  const plan = lastCall('chat.postMessage', c => /zip_open/.test(c.params.blocks || ''));
  const blocks = JSON.parse(plan.params.blocks);
  assert.deepStrictEqual(checkBlocks(blocks, 'message'), []);
  assert.ok(/要確認 1件/.test(plan.params.blocks));
  assert.ok(slackCalls.slice(before).some(c => c.method === 'files.completeUploadExternal'), '振り分け案.md を添付');
  assert.ok(!slackCalls.slice(before).some(c => c.method === 'chat.postMessage' && /ドキュメントを作ります/.test(c.params.blocks || '')), 'Bot自身の添付で文書作成が動かない');
});

step('配置先モーダル → 新しいフォルダ「project-root」の下へ配置（同名は日付付きの別名）', () => {
  const btn = job.zipPlanBlocks.flatMap(b => b.elements || []).find(e => e.action_id === 'zip_open');
  interact({ type: 'block_actions', trigger_id: 't', actions: [btn], container: { type: 'message', message_ts: job.zipPlanTs, channel_id: 'D1' }, message: { blocks: job.zipPlanBlocks } });
  const view = JSON.parse(lastCall('views.open').params.view);
  assert.deepStrictEqual(checkBlocks(view.blocks, 'modal'), []);
  const folderSel = view.blocks.find(b => b.block_id === 'folder').element;
  const key = folderSel.option_groups[0].options.find(o => o.text.text === '案件A').value;
  const unsureBlock = view.blocks.find(b => /^u_/.test(b.block_id));
  assert.ok(unsureBlock && /tmp\/作業中\.txt/.test(unsureBlock.label.text));
  const values = {};
  view.blocks.filter(b => b.type === 'input').forEach(b => { values[b.block_id] = { v: { type: b.element.type, value: null } }; });
  values.folder = { v: { type: 'static_select', selected_option: { value: key } } };
  values.newdir = { v: { type: 'plain_text_input', value: '' } };
  values.policy = { v: { type: 'radio_buttons', selected_option: { value: 'rename' } } };
  values[unsureBlock.block_id] = { v: { type: 'static_select', selected_option: { value: '07_tmp' } } };
  const res = interact({ type: 'view_submission', view: Object.assign({}, view, { state: { values } }) });
  assert.strictEqual(res.body, '');
  env.runWorker();
  const j = JSON.parse(run(`JSON.stringify(Jobs.load(Registry.list()[0], '${job.id}'))`));
  assert.strictEqual(j.step, 'done', j.lastError);
  const at = p => env.findPath(proj.getId(), p);
  assert.ok(at('02_src/frontend/src/App.tsx'));
  assert.ok(at('02_src/backend/src/Main.java'));
  assert.ok(at('04_infra/docker/docker-compose.yml'));
  assert.ok(at('07_tmp/作業中.txt'), 'Driveなら 07_tmp にも置ける');
  assert.deepStrictEqual(at('06_assets/logo.png').data, png, '画像は中身が壊れない');
  assert.strictEqual(at('README.md').content, '# 既存のREADME', '既存は上書きしない');
  const renamed = Object.values(env.drive.items).find(x => /^README_\d{8}-\d{4}\.md$/.test(x.name) && x.parent === proj.getId());
  assert.ok(renamed, '日付付きの別名で保存');
  const cl = at('CHANGELOG.md').content;
  assert.ok(/ZIP取り込み「案件資料\.zip」/.test(cl) && /02_src\/frontend：2件/.test(cl), cl);
  const done = lastCall('chat.update', c => /件\* を配置しました/.test(c.params.blocks || ''));
  assert.ok(done, '完了の表示');
  const temp = Object.values(env.drive.items).find(x => x.name === 'zip_' + job.id);
  assert.ok(temp.trashed, '一時フォルダを片付ける');
  assert.ok(ctx.__auditRows.some(r => r[3] === 'ZIPの配置'), '監査ログ');
});

step('配置したファイルが次回の検索対象になる', () => {
  const hits = JSON.parse(run(`JSON.stringify(createAdapter_(Registry.list()[0], Registry.list()[0].sources[0]).search(['会員登録'], {}).map(h => h.path))`));
  assert.ok(hits.includes('案件A/01_docs/requirements/要件定義書_v1.md'), hits.join(','));
});

step('大きすぎるZIPは受け付けない', () => {
  const before = slackCalls.length;
  post({ type: 'event_callback', token: 'dummy-verification-token', team_id: 'T1', event_id: 'Z2', event: { type: 'message', subtype: 'file_share', channel_type: 'im', user: 'U1', channel: 'D1', ts: '2.2', text: '', files: [{ id: 'FBIG', name: 'big.zip', filetype: 'zip', size: 50 * 1024 * 1024 }] } });
  assert.ok(slackCalls.slice(before).some(c => /ZIPが大きすぎます/.test(c.params.text || '')));
});

step('ZIP以外のファイルやBot自身の投稿には反応しない', () => {
  const before = slackCalls.length;
  post({ type: 'event_callback', token: 'dummy-verification-token', team_id: 'T1', event_id: 'Z3', event: { type: 'message', subtype: 'file_share', channel_type: 'im', user: 'U1', channel: 'D1', ts: '3.3', text: 'これ見て', files: [{ id: 'F2', name: 'a.png' }] } });
  post({ type: 'event_callback', token: 'dummy-verification-token', team_id: 'T1', event_id: 'Z4', event: { type: 'message', channel_type: 'im', user: 'UBOT', channel: 'D1', ts: '4.4', text: '📎 全ファイルの振り分け案です。' } });
  assert.strictEqual(slackCalls.slice(before).filter(c => c.method === 'chat.postMessage').length, 0);
});

step('想定外のエラーが記録されていない', () => { assert.deepStrictEqual(ctx.__errors, []); });

console.log(failures ? `\n${failures} 件失敗` : '\nすべて成功');
process.exit(failures ? 1 : 0);

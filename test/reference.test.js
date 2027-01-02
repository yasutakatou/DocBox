// 資料選び：A（依頼文で指定されたファイルは必ず読む）と B（ファイル名の一覧から Gemini が選ぶ）
// 事例のファイルは、検索語（Kubernetes・構築手順）と文字が一致しない内容にして、キーワード検索だけでは拾えない状況を作る。
const assert = require('assert');
const { makeEnv } = require('./harness');
const env = makeEnv(process.argv[2]);
const { ctx, run } = env;
let failures = 0;
const step = (name, fn) => { try { fn(); console.log('✓', name); } catch (e) { failures++; console.log('✗', name, '\n   ', e.stack.split('\n').slice(0, 4).join('\n    ')); } };

env.props.script.SLACK_BOT_TOKEN = 'dummy-slack-bot-token';
env.props.script.SLACK_VERIFICATION_TOKEN = 'dummy-verification-token';
env.props.script.GEMINI_API_KEY = 'dummy-gemini-key';

// ソース置き場：事例1件 ＋ 検索語によく当たる長い資料30件（文字数の枠を埋める）＋ アクセス制限のフォルダ
const src = env.folder('src');
const docs = env.folder('docs', src.getId());
const jirei = env.folder('事例', docs.getId());
const misc = env.folder('misc', docs.getId());
const secret = env.folder('極秘', docs.getId());
const example = env.file(jirei.getId(), 'k8s_single_cluster.md', '# 社内の導入事例\nkubeadm init でコントロールプレーンを作り、flannel を入れた。');
for (let i = 0; i < 30; i++) env.file(misc.getId(), `note_${String(i).padStart(2, '0')}.md`, ('Kubernetes 構築手順 のメモ。'.repeat(400)));
env.file(secret.getId(), 'x.md', '秘密');
const project = JSON.parse(run(`JSON.stringify(Registry.create({ name: 'P', sources: [{ id: 'l00000001', type: 'drive', conf: { folderId: '${src.getId()}' }, label: 'src', status: 'ok' }] }))`));
// アクセス制限：docs/極秘 は U9 だけ（キャッシュに直接置く）
run(`CacheService.getScriptCache().put('acl_all_v2', JSON.stringify({ rules: [{ id: 'r1', row: 2, pid: '${project.id}', l: 'l00000001', p: 'docs/極秘', users: ['U9'], groups: [], channels: [], write: false, failsafe: false, problems: [] }], problems: [], at: 0 }), 600)`);

// Gemini の代わり
let pickAnswer = () => ({ picks: [] });
const llmLog = [];
ctx.__llm = req => {
  llmLog.push(req);
  if (/受付担当/.test(req.system)) return { text: JSON.stringify({ document_title: 'シングルクラスター構築手順', focus: '', search_keywords: ['Kubernetes', '構築手順'], web_query: 'q', new_template: { name: '構築手順書' } }), references: [] };
  if (/読むべき資料/.test(req.system)) return { text: JSON.stringify(pickAnswer(req.messages[0].content)), references: [] };
  if (/文書の特徴」を抜き出して/.test(req.system)) return { text: '<template>\n---\nname: 構築手順書\n---\n# 構築手順書\n## 文書の特徴\n- x\n## 章構成\n### 1. 手順\nx\n## チェックリスト\n- y\n</template>', references: [] };
  return { text: '## 1. 手順\n本文', references: [] };
};
run('LLM.call = req => __llm(req);');

/** ジョブを作って、資料選び・検索・要約まで進める（要約のあと「ドキュメントを生成しますか？」で止まる） */
const runJob = (request, extra) => {
  const job = JSON.parse(run(`JSON.stringify(Jobs.create(Registry.list()[0], Object.assign({ kind: 'doc', step: 'plan', mode: 'web', useWeb: true, request: ${JSON.stringify(request)}, user: 'U1', selectedBy: 'U1', channel: 'D1', flat: true, statusTs: '1', log: [] }, ${JSON.stringify(extra || {})})))`));
  run(`Queue.enqueue({ p: '${project.id}', j: '${job.id}' })`);
  env.runWorker();
  return JSON.parse(run(`JSON.stringify(Jobs.load(Registry.list()[0], '${job.id}'))`));
};
const paths = j => j.context.map(c => c.rel);
const EX = 'docs/事例/k8s_single_cluster.md';

step('（比較）指定もGeminiの選択も無いと、キーワード検索だけでは事例を拾えない', () => {
  const j = runJob('シングルクラスターの構築手順を作って');
  assert.strictEqual(j.step, 'await_doc', j.lastError);
  assert.ok(!paths(j).includes(EX), paths(j).join(','));
});

step('A：依頼文のファイル名（日本語の文の中・空白なし）で指定すると、必ず先頭で読む', () => {
  const j = runJob('事例のk8s_single_cluster.mdを参考に、シングルクラスターの構築手順を作って');
  assert.strictEqual(j.context[0].rel, EX);
  assert.strictEqual(j.context[0].why, '依頼文で指定');
  assert.ok(/flannel/.test(j.context[0].text), '中身を渡す');
  assert.ok(j.log.some(l => /指定 1件/.test(l)));
  const dg = llmLog.filter(r => /資料係です。依頼に対して/.test(r.system)).slice(-1)[0];
  assert.ok(/### src › docs\/事例\/k8s_single_cluster\.md（重要：依頼文で指定）\n# 社内の導入事例/.test(dg.messages[0].content), '要約でも「重要」として先頭に渡す');
  // Gemini の執筆プロンプトに事例が入る
  const w = llmLog.filter(r => /今回書く章/.test(r.messages[0].content || '')).slice(-1)[0];
  assert.ok(!w || /k8s_single_cluster/.test(w.messages[0].content));
});

step('A：「検索の設定」で別のフォルダに絞っていても、指定したファイルは読む', () => {
  const j = runJob('`k8s_single_cluster.md` を見て手順書を作って', { scope: [{ l: 'l00000001', p: 'docs/misc' }], scopeLabel: 'src/docs/misc' });
  assert.ok(paths(j).includes(EX));
  assert.ok(paths(j).filter(p => p !== EX).every(p => /^docs\/misc\//.test(p)), 'キーワード検索は範囲の中だけ');
});

step('A：Google Drive のURL（Slackのリンク形式）で指定しても読む', () => {
  const j = runJob(`<https://drive.google.com/file/d/${example.getId()}/view?usp=sharing|事例> を参考に構築手順`);
  assert.strictEqual(j.context[0].rel, EX);
});

step('A：見つからない指定・アクセス制限で読めない指定は、読まずに知らせる', () => {
  const j = runJob('nothing.md と 極秘/x.md を参考に構築手順');
  assert.deepStrictEqual(j.refMisses, ['nothing.md']);
  assert.deepStrictEqual(j.refBlocked, ['src › docs/極秘/x.md']);
  assert.ok(!paths(j).includes('docs/極秘/x.md'));
  assert.ok(j.log.some(l => /見つからない指定：nothing\.md/.test(l) && /アクセス制限で読めない指定：1件/.test(l)));
});

step('B：ファイル名を指定しなくても、Gemini が一覧から事例を選ぶ（検索範囲の中だけを見せる）', () => {
  let shown = '';
  pickAnswer = content => {
    shown = content;
    const line = content.split('\n').find(l => /k8s_single_cluster/.test(l));
    return { picks: line ? [{ n: Number(line.split(':')[0]), reason: 'シングルクラスターの事例' }] : [] };
  };
  const j = runJob('シングルクラスターの事例を参考に、構築手順を作って', { scope: [{ l: 'l00000001', p: 'docs/事例' }], scopeLabel: 'src/docs/事例' });
  assert.ok(/\[src\] docs\/事例\/k8s_single_cluster\.md/.test(shown), 'ファイル名の一覧を見せる');
  assert.ok(!/note_00/.test(shown) && !/極秘/.test(shown), '検索範囲の外・アクセス制限のファイルは見せない');
  assert.strictEqual(j.context[0].rel, EX);
  assert.strictEqual(j.context[0].why, 'Geminiが選択');
  assert.ok(j.log.some(l => /Geminiが選択 1件/.test(l)));
});

step('B：範囲を絞らなくても、文字数の枠を長い資料に取られずに事例が入る', () => {
  const j = runJob('シングルクラスターの事例を参考に、構築手順を作って');
  assert.ok(paths(j).includes(EX), paths(j).join(','));
  assert.ok(j.context.length > 1, 'キーワード検索の結果も続けて入る');
});

step('Gemini の資料選びが失敗しても、検索は続ける', () => {
  pickAnswer = () => { throw new Error('boom'); };
  const j = runJob('シングルクラスターの構築手順を作って');
  assert.strictEqual(j.step, 'await_doc', j.lastError);
  assert.ok(j.searchWarnings.some(w => /資料選びに失敗/.test(w)));
  pickAnswer = () => ({ picks: [] });
});

step('生成物の「参照した資料」に、選んだ理由と読めなかった指定が載る', () => {
  const j = runJob('k8s_single_cluster.md と nothing.md を参考に構築手順');
  // 「ドキュメントを生成する」→ テンプレート案 →「追加せずに作成」と同じ進め方
  const go = stepName => { run(`(function(){ const p = Registry.list()[0]; const j = Jobs.load(p, '${j.id}'); j.step = ${JSON.stringify(stepName)}; Jobs.save(j); Queue.enqueue({ p: p.id, j: j.id }); })()`); env.runWorker(); };
  go('research_template');
  go('outline');
  const done = JSON.parse(run(`JSON.stringify(Jobs.load(Registry.list()[0], '${j.id}'))`));
  assert.strictEqual(done.step, 'await_approval', done.lastError); // 生成が終わり「ソース置き場に追加してよいか」で止まる
  const md = env.drive.items[done.outputFileId].data.toString('utf8');
  assert.ok(/\[src › docs\/事例\/k8s_single_cluster\.md\]\([^)]*\)（依頼文で指定）/.test(md), md.slice(-600));
  assert.ok(/## 読めなかった指定\n\n- nothing\.md：ソース置き場に見つかりませんでした/.test(md));
});

step('ファイル指定の取り出し（GitHubのURL・かぎかっこ・パス）', () => {
  const refs = JSON.parse(run(`JSON.stringify(extractFileRefs_('https://github.com/Acme/App/blob/main/docs/jirei/k8s.md と「導入事例」と docs\\\\設計\\\\a.yaml を見て'))`));
  assert.deepStrictEqual(refs.map(r => [r.kind, r.value]), [['github', 'docs/jirei/k8s.md'], ['name', 'docs/設計/a.yaml'], ['name', '導入事例']]);
  const gh = { id: 'lg', type: 'github', label: 'app', conf: { owner: 'acme', repo: 'app', basePath: 'docs' } };
  assert.strictEqual(run(`fileMatchesRef_(${JSON.stringify(refs[0])}, 'lg', ${JSON.stringify(gh)}, { path: 'jirei/k8s.md' })`), true, 'basePath を考えて一致');
  assert.strictEqual(run(`fileMatchesRef_({ kind: 'name', value: 'ほげa.md', strict: true }, 'l', { type: 'drive' }, { path: 'x/a.md' })`), true);
  assert.strictEqual(run(`fileMatchesRef_({ kind: 'name', value: 'data.md', strict: true }, 'l', { type: 'drive' }, { path: 'x/a.md' })`), false, '英数字が続く場合は別のファイル');
});

step('想定外のエラーが記録されていない', () => { assert.deepStrictEqual(ctx.__errors.filter(e => !/boom/.test(e)), []); });
console.log(failures ? `\n${failures} 件失敗` : '\nすべて成功');
process.exit(failures ? 1 : 0);

// 通しテスト：案件登録 → 接続確認 → サンプル書き込み → 依頼 → テンプレート選択（検索フォルダ指定）
//            → 生成 → 保存先フォルダ選択（新規フォルダ）→ 配置、と Web事例ルート（テンプレート提案→フォルダを選んで保存）
const assert = require('assert');
const { makeEnv, checkBlocks } = require('./harness');
const env = makeEnv(process.argv[2]);
const { ctx, run, slackCalls } = env;
let failures = 0;
const step = (name, fn) => { try { fn(); console.log('✓', name); } catch (e) { failures++; console.log('✗', name, '\n   ', e.stack.split('\n').slice(0, 3).join('\n    ')); } };

env.props.script.SLACK_BOT_TOKEN = 'dummy-slack-bot-token';
env.props.script.SLACK_VERIFICATION_TOKEN = 'dummy-verification-token';
env.props.script.GEMINI_API_KEY = 'k';

// Gemini の代わり
const llmLog = [];
ctx.__llm = (req) => {
  llmLog.push(req);
  const sys = req.system;
  if (/選択肢を3つ/.test(sys)) { // 受付：3つの選択肢とテンプレートの判定
    const c = req.messages[0].content;
    const api = /API/.test(c.split('# テンプレート一覧')[0]);
    const line = c.split('\n').find(l => /^- \w+: 非機能要件定義書/.test(l));
    return { text: JSON.stringify({
      options: [
        { label: '非機能要件の一覧', desc: '要件を表にまとめる', request: api ? 'APIの仕様を文書にして' : '非機能要件を一覧にして', kind: 'generate' },
        { label: '監視設定を原文で', desc: '設定をそのまま抜き出す', request: '監視の設定を原文のまま見せて', kind: 'quote' },
        { label: '可用性の目標', desc: '目標値を確認する', request: '可用性の目標値を教えて', kind: 'generate' },
      ],
      template: api ? { id: null, reason: '一覧は要件定義と設計書だけで、APIの文書がないため' } : { id: line ? line.slice(2).split(':')[0] : null, reason: '非機能要件の依頼のため' },
    }), references: [] };
  }
  if (/資料係です。依頼に対して/.test(sys)) { // 要約（コマンドは原文のまま）
    return { text: '<summary>可用性 99.9% が目標です。</summary>\n<body>- 可用性 99.9%（出典: docs/arch.md）\n```\nkubectl get nodes\n- not a bullet\n```</body>', references: [] };
  }
  if (/受付担当/.test(sys)) {
    const api = /API/.test(req.messages[0].content);
    return { text: JSON.stringify({ document_title: api ? 'テスト案件 API設計書' : 'テスト案件 非機能要件', focus: api ? '' : '非機能要件', search_keywords: ['可用性', 'monitoring', 'availability'], web_query: 'q', new_template: { name: 'API設計書', description: 'API', aliases: ['API仕様'] } }), references: [] };
  }
  if (/章の番号/.test(sys)) return { text: '{"indices":[0,5]}', references: [] };
  if (/文書の特徴」を抜き出して/.test(sys)) {
    return {
      text: '<template>\n---\nname: API設計書\ndescription: APIの仕様\naliases: API仕様, API定義書\n---\n# API設計書\n\n## 文書の特徴\n- 目的：APIの契約を決める\n- 読み手：開発者\n\n## 章構成\n### 1. 概要\n対象API\n### 2. エンドポイント一覧\n| メソッド | パス |\n### 3. エラー\nエラーコード\n\n## チェックリスト\n- 全エンドポイントに例がある\n</template>\n<notes>- OpenAPIが標準 https://example.com/oas</notes>',
      references: [{ url: 'https://example.com/oas', title: 'OAS' }],
    };
  }
  if (/公開事例・業界標準を調べ/.test(sys)) return { text: '- IPA非機能要求グレード https://example.com/ipa', references: [{ url: 'https://example.com/ipa', title: 'IPA' }] };
  const m = req.messages[0].content.match(/# 今回書く章\n## (.+)/);
  return { text: `## ${m ? m[1] : '?'}\n\n本文です（出典: docs/arch.md）。`, references: [] };
};
run('LLM.call = req => __llm(req);');

const post = (body) => run(`doPost(${JSON.stringify({ postData: { contents: JSON.stringify(body) }, parameter: {} })})`);
const interact = (payload) => run(`doPost(${JSON.stringify({ parameter: { payload: JSON.stringify(Object.assign({ token: 'dummy-verification-token', team: { id: 'T1' }, user: { id: 'U1' } }, payload)) } })})`);
const lastCall = (method, pred) => slackCalls.filter(c => c.method === method && (!pred || pred(c))).slice(-1)[0];
const blocksOf = c => JSON.parse(c.params.blocks || c.params.view || 'null');
const viewOf = c => JSON.parse(c.params.view);
const findEl = (blocks, actionPrefix) => { for (const b of blocks) for (const e of (b.elements || []).concat(b.accessory ? [b.accessory] : [])) if (e.action_id && e.action_id.indexOf(actionPrefix) === 0) return { b, e }; return null; };
const formVals = (view, vals) => {
  const values = {};
  view.blocks.filter(b => b.type === 'input').forEach(b => {
    const v = vals[b.block_id];
    values[b.block_id] = { v: v === undefined ? { type: b.element.type, value: null } : (typeof v === 'object' ? v : { type: 'plain_text_input', value: v }) };
  });
  return values;
};
/** 「⚙️ 変更する」→ 検索の設定モーダルを開く */
const openScope = (blocks, user, channel) => {
  interact({ type: 'block_actions', trigger_id: 'ts', user: { id: user || 'U1' }, actions: [findEl(blocks, 'scope_open').e], container: { type: 'message', message_ts: '2000', channel_id: channel || 'C1' }, message: { blocks } });
  return env.lastView();
};
const modalFolderLabels = view => view.blocks.find(b => b.block_id === 'scope').element.option_groups[0].options.map(o => o.text.text);
const submit = (view, vals) => interact({ type: 'view_submission', view: Object.assign({}, view, { state: { values: formVals(view, vals) } }) });

// Driveに資料とテンプレート置き場を用意
const src = env.folder('src');
const docs = env.folder('docs', src.getId());
env.folder('設計', docs.getId());
env.folder('src', src.getId());
env.file(docs.getId(), 'arch.md', '# アーキテクチャ\n可用性 99.9% を目標。monitoring は Datadog。');
env.file(src.getId(), 'README.md', 'availability notes');
const tplStore = env.folder('templates');

let project;
step('案件登録モーダル：不正URLはその欄にエラー', () => {
  run(`onManage_({trigger_id:'t', user:{id:'U1'}, response_url:null}, 'proj_new', {}, 'U1')`);
  const view = env.lastView();
  assert.deepStrictEqual(checkBlocks(view.blocks, 'modal'), []);
  const res = submit(view, { name: 'テスト案件', src_url: 'https://example.com/x', tpl_url: 'https://drive.google.com/drive/folders/' + tplStore.getId(), src_auth: '' });
  const body = JSON.parse(res.body);
  assert.strictEqual(body.response_action, 'errors');
  assert.ok(body.errors.src_url && !body.errors.tpl_url, JSON.stringify(body.errors));
});

step('案件登録：Driveのソース置き場とテンプレート置き場を登録し、接続確認', () => {
  const view = env.lastView();
  const res = submit(view, { name: 'テスト案件', src_url: 'https://drive.google.com/drive/folders/' + src.getId(), tpl_url: 'https://drive.google.com/drive/folders/' + tplStore.getId(), tpl_auth: 'abc' });
  assert.ok(JSON.parse(res.body).errors.tpl_auth, 'Driveに認証情報を入れたらエラー');
  const res2 = submit(view, { name: 'テスト案件', src_url: 'https://drive.google.com/drive/folders/' + src.getId(), tpl_url: 'https://drive.google.com/drive/folders/' + tplStore.getId() });
  assert.ok(env.isAck(res2), '「受け付けました」の画面に切り替える');
  env.runWorker();
  project = JSON.parse(run(`JSON.stringify(Registry.list()[0])`));
  assert.strictEqual(project.sources[0].status, 'ok', JSON.stringify(project.sources[0]));
  assert.strictEqual(project.templateStore.status, 'ok');
  assert.strictEqual(project.sources[0].label, 'src');
  const dms = slackCalls.filter(c => c.method === 'chat.postMessage' && c.params.channel === 'U1').map(c => c.params.text);
  assert.ok(dms.some(t => /フォルダ 3件/.test(t)), dms.join('\n'));
  assert.ok(dms.some(t => /テンプレート 0件/.test(t)), dms.join('\n'));
  assert.deepStrictEqual(ctx.__errors, []);
});

step('ホーム画面の制約', () => {
  const home = viewOf(lastCall('views.publish'));
  assert.deepStrictEqual(checkBlocks(home.blocks, 'home'), []);
});

step('サンプルテンプレートの書き込み', () => {
  interact({ type: 'block_actions', actions: [{ action_id: 'loc_menu', selected_option: { value: JSON.stringify({ p: project.id, a: 'seed', l: project.templateStore.id }) } }], response_url: 'https://hooks/x', container: { type: 'message', is_ephemeral: true }, channel: { id: 'C1' } });
  env.runWorker();
  assert.ok(env.findPath(tplStore.getId(), '要件定義書.md'));
  assert.ok(env.findPath(tplStore.getId(), '_rules.md'));
  const idx = JSON.parse(run(`JSON.stringify(ProjectIndex.cached(Registry.list()[0]))`));
  assert.strictEqual(idx.templates.items.length, 3, JSON.stringify(idx.templates.items.map(i => i.path)));
  assert.ok(/共通ルール/.test(idx.templates.rules));
});

let job1, selBlocks;
let selTs;
step('依頼 → 受付 → 種類の違う3つの選択肢・テンプレートの判定・検索の設定を出す', () => {
  const before = slackCalls.length;
  post({ type: 'event_callback', token: 'dummy-verification-token', team_id: 'T1', event_id: 'E1', event: { type: 'app_mention', user: 'U1', channel: 'C1', ts: '111.1', text: '<@UBOT> 要件定義書の非機能要件を作って' } });
  const ack = slackCalls.slice(before).find(x => x.method === 'chat.postMessage');
  assert.strictEqual(ack.params.thread_ts, '111.1');
  assert.ok(/依頼の内容を確認しています/.test(ack.params.text));
  env.runWorker();
  const upd = slackCalls.slice(before).filter(x => x.method === 'chat.update' && /intent_0/.test(x.params.blocks || '')).slice(-1)[0];
  selTs = upd.params.ts;
  selBlocks = blocksOf(upd);
  assert.deepStrictEqual(checkBlocks(selBlocks, 'message'), []);
  const intents = selBlocks.flatMap(b => b.elements || []).filter(e => /^intent_/.test(e.action_id)).map(e => e.text.text);
  assert.deepStrictEqual(intents, ['非機能要件の一覧', '監視設定を原文で', '可用性の目標']);
  assert.ok(/どのような内容を希望しますか/.test(upd.params.blocks));
  assert.ok(/原文をそのまま載せます/.test(upd.params.blocks), '引用の選択肢だと分かる');
  const tpl = selBlocks.find(b => b.block_id === 'template');
  assert.ok(/テンプレート\*：非機能要件定義書/.test(tpl.text.text) && /非機能要件の依頼のため/.test(tpl.text.text));
  assert.strictEqual(tpl.accessory.initial_option.text.text, '非機能要件定義書');
  assert.ok(/検索するフォルダ：すべて/.test(JSON.stringify(selBlocks)), '今の検索の設定を表示');
  const view = openScope(selBlocks, 'U1', 'C1');
  assert.deepStrictEqual(checkBlocks(view.blocks, 'modal'), []);
  const labels = modalFolderLabels(view);
  assert.deepStrictEqual(labels, ['（全体）', 'docs', 'docs/設計', 'src'], labels.join(','));
  assert.ok(!view.blocks.some(b => b.block_id === 'newdir'), '検索時は新規フォルダを指定できない');
  job1 = JSON.parse(findEl(selBlocks, 'intent_0').e.value).j;
});

step('選択肢を選ぶ → 資料を集めて、まず簡単な要約（コマンドは原文のまま）→「ドキュメントを生成しますか？」', () => {
  // 検索の設定：フォルダ docs、Webの公開事例も参考にする
  const view = openScope(selBlocks, 'U1', 'C1');
  const docsOpt = view.blocks.find(b => b.block_id === 'scope').element.option_groups[0].options.find(o => o.text.text === 'docs');
  const webOpt = view.blocks.find(b => b.block_id === 'web').element.options[0];
  assert.ok(env.isAck(submit(view, { scope: { type: 'multi_static_select', selected_options: [docsOpt] }, web: { type: 'checkboxes', selected_options: [webOpt] } })));
  env.runWorker(); // 選択画面の表示の更新はワーカーで
  const upd = lastCall('chat.update', c => /intent_0/.test(c.params.blocks || ''));
  assert.ok(/検索するフォルダ：src\/docs/.test(upd.params.blocks) && /Webの公開事例：参考にする/.test(upd.params.blocks), '選択画面に設定が反映');
  selBlocks = blocksOf(upd);
  const btn = findEl(selBlocks, 'intent_0').e;
  interact({ type: 'block_actions', actions: [btn], container: { type: 'message', message_ts: selTs, channel_id: 'C1' }, message: { blocks: selBlocks }, response_url: 'https://hooks/y' });
  env.runWorker();
  const job = JSON.parse(run(`JSON.stringify(Jobs.load(Registry.list()[0], '${job1}'))`));
  assert.strictEqual(job.step, 'await_doc', job.lastError);
  assert.strictEqual(job.intent.label, '非機能要件の一覧');
  assert.ok(job.webNotes, 'Web参考メモ');
  const dg = lastCall('chat.postMessage', c => /doc_yes/.test(c.params.blocks || ''));
  assert.deepStrictEqual(checkBlocks(blocksOf(dg), 'message'), []);
  assert.ok(/ドキュメントを生成しますか/.test(dg.params.blocks));
  assert.ok(/```\\nkubectl get nodes\\n- not a bullet\\n```/.test(dg.params.blocks), 'コードブロックの中は加工しない（箇条書きに変えない）');
  const planReq = llmLog.filter(r => /作業計画/.test(r.system)).slice(-1)[0].messages[0].content;
  assert.ok(/非機能要件を一覧にして/.test(planReq) && /元の依頼：要件定義書の非機能要件を作って/.test(planReq), '選んだ選択肢の依頼文で進める');
});

step('「ドキュメントを生成する」→ テンプレートに沿って作り、Slackには本文を出さずファイルだけ添付', () => {
  const job0 = JSON.parse(run(`JSON.stringify(Jobs.load(Registry.list()[0], '${job1}'))`));
  const btn = findEl(job0.digestBlocks, 'doc_yes').e;
  const before = slackCalls.length;
  interact({ type: 'block_actions', actions: [btn], container: { type: 'message', message_ts: job0.digestTs, channel_id: 'C1' }, message: { blocks: job0.digestBlocks } });
  env.runWorker();
  const job = JSON.parse(run(`JSON.stringify(Jobs.load(Registry.list()[0], '${job1}'))`));
  assert.strictEqual(job.step, 'await_approval', job.lastError);
  assert.strictEqual(job.sections.length, 2);
  const w = llmLog.filter(r => /今回書く章/.test(r.messages[0].content)).slice(-1)[0];
  assert.ok(/この文書の特徴[\s\S]*IPA「非機能要求グレード」/.test(w.system), '特徴がプロンプトに入る');
  assert.ok(/共通ルール/.test(w.system), '_rules.md が入る');
  assert.ok(/原文を加工せずにそのまま載せる/.test(w.system), 'コマンドや引用は原文のまま');
  assert.ok(/要約で抜き出した内容（原文のまま使える）[\s\S]*kubectl get nodes/.test(w.messages[0].content), '要約の抜き出しを使う');
  const calls = slackCalls.slice(before);
  assert.ok(calls.some(c => c.method === 'files.completeUploadExternal'), 'ファイルを添付');
  const res = calls.filter(c => c.method === 'chat.postMessage' && /place_open/.test(c.params.blocks || '')).slice(-1)[0];
  assert.deepStrictEqual(checkBlocks(blocksOf(res), 'message'), []);
  assert.ok(!/本文です/.test(res.params.blocks), 'Slackには本文を出さない');
  assert.ok(/添付ファイルを見てください/.test(res.params.blocks));
});

step('保存先モーダル：既存フォルダを選び、新しいフォルダ名を指定して配置', () => {
  const job = JSON.parse(run(`JSON.stringify(Jobs.load(Registry.list()[0], '${job1}'))`));
  const resultBlocks = job.resultBlocks;
  const btn = findEl(resultBlocks, 'place_open').e;
  interact({ type: 'block_actions', trigger_id: 'tt', actions: [btn], container: { type: 'message', message_ts: job.resultTs, channel_id: 'C1' }, message: { blocks: resultBlocks } });
  const view = env.lastView();
  assert.deepStrictEqual(checkBlocks(view.blocks, 'modal'), []);
  const sel = view.blocks.find(b => b.block_id === 'folder').element;
  const docsKey = sel.option_groups[0].options.find(o => o.text.text === 'docs').value;
  assert.ok(view.blocks.find(b => b.block_id === 'newdir'), '新しいフォルダ名の欄がある');
  // 不正なフォルダ名
  const bad = JSON.parse(submit(view, { folder: { type: 'static_select', selected_option: { value: docsKey } }, newdir: '../x', fname: 'a.md' }).body);
  assert.ok(bad.errors.newdir);
  const ok = submit(view, { folder: { type: 'static_select', selected_option: { value: docsKey } }, newdir: '設計書/2026', fname: '非機能要件' });
  assert.ok(env.isAck(ok));
  env.runWorker();
  const placed = env.findPath(src.getId(), 'docs/設計書/2026/非機能要件.md');
  assert.ok(placed, '選んだフォルダの中に新しいフォルダを作って保存');
  assert.ok(/本文です/.test(placed.content));
  const upd = lastCall('chat.update', c => /ソース置き場に追加しました/.test(c.params.blocks || ''));
  assert.ok(upd);
  const pj = JSON.parse(run(`JSON.stringify(Registry.list()[0])`));
  assert.strictEqual(pj.lastDir[pj.sources[0].id], 'docs/設計書/2026', '前回のフォルダを覚える');
});

step('配置した生成物が次回の検索対象になり、新しいフォルダも選択肢に出る', () => {
  const before = slackCalls.length;
  post({ type: 'event_callback', token: 'dummy-verification-token', team_id: 'T1', event_id: 'E2', event: { type: 'message', channel_type: 'im', user: 'U1', channel: 'D1', ts: '222.2', text: '非機能要件定義書を作って' } });
  const c = slackCalls.slice(before).find(x => x.method === 'chat.postMessage' || x.method === 'chat.update');
  // キャッシュは配置で無効化されるため、ワーカーが選択画面を出す
  env.runWorker();
  const sel = slackCalls.slice(before).filter(x => /scope_open/.test(x.params.blocks || '')).slice(-1)[0];
  const labels = modalFolderLabels(openScope(blocksOf(sel), 'U1', 'D1'));
  assert.ok(labels.includes('docs/設計書/2026'), labels.join(','));
  const hits = JSON.parse(run(`JSON.stringify(createAdapter_(Registry.list()[0], Registry.list()[0].sources[0]).search(['可用性'], {within:['docs/設計書']}).map(h=>h.path))`));
  assert.deepStrictEqual(hits, ['docs/設計書/2026/非機能要件.md']);
  assert.ok(c.params.thread_ts === undefined, 'DMはスレッドにしない');
  // 選択肢を選び、要約のあと「ここで終わる」
  const blocks = blocksOf(sel);
  interact({ type: 'block_actions', actions: [findEl(blocks, 'intent_1').e], container: { type: 'message', message_ts: sel.params.ts, channel_id: 'D1' }, message: { blocks } });
  env.runWorker();
  const jid = JSON.parse(findEl(blocks, 'intent_1').e.value).j;
  let j = JSON.parse(run(`JSON.stringify(Jobs.load(Registry.list()[0], '${jid}'))`));
  assert.strictEqual(j.step, 'await_doc', j.lastError);
  assert.strictEqual(j.intent.kind, 'quote');
  assert.ok(/「引用・情報提供」/.test(llmLog.filter(r => /資料係です。依頼に対して/.test(r.system)).slice(-1)[0].system), '引用の選択肢では原文中心に');
  interact({ type: 'block_actions', actions: [findEl(j.digestBlocks, 'doc_no').e], container: { type: 'message', message_ts: j.digestTs, channel_id: 'D1' }, message: { blocks: j.digestBlocks } });
  j = JSON.parse(run(`JSON.stringify(Jobs.load(Registry.list()[0], '${jid}'))`));
  assert.strictEqual(j.step, 'done');
  assert.ok(lastCall('chat.update', c => /要約だけで終わりました/.test(c.params.blocks || '')));
});

let job2;
step('テンプレートにない文書 → 理由を出し、テンプレートを変えられる → 要約 → 生成するとWeb事例からテンプレート案', () => {
  const before = slackCalls.length;
  post({ type: 'event_callback', token: 'dummy-verification-token', team_id: 'T1', event_id: 'E3', event: { type: 'app_mention', user: 'U1', channel: 'C1', ts: '333.3', text: '<@UBOT> API設計書を作って' } });
  env.runWorker();
  let sel = slackCalls.slice(before).filter(x => /intent_0/.test(x.params.blocks || '')).slice(-1)[0];
  let blocks = blocksOf(sel);
  const ts = sel.params.ts;
  const tpl = () => blocks.find(b => b.block_id === 'template');
  assert.ok(/テンプレート\*：なし/.test(tpl().text.text) && /APIの文書がないため/.test(tpl().text.text), 'なぜ無いかを出す');
  assert.strictEqual(blocks.flatMap(b => b.elements || []).filter(e => /^intent_/.test(e.action_id)).length, 3, '無いときも3つの選択肢');
  // テンプレートを「要件定義書」に変える → 表示が変わる → 「使わない」に戻す
  const choose = label => {
    const opt = tpl().accessory.options.find(o => o.text.text === label);
    interact({ type: 'block_actions', actions: [{ action_id: 'tpl_choose', selected_option: opt }], container: { type: 'message', message_ts: ts, channel_id: 'C1' }, message: { blocks } });
    env.runWorker();
    sel = lastCall('chat.update', c => c.params.ts === ts && /intent_0/.test(c.params.blocks || ''));
    blocks = blocksOf(sel);
  };
  choose('要件定義書');
  assert.ok(/テンプレート\*：要件定義書/.test(tpl().text.text) && /さんが選択/.test(tpl().text.text));
  choose('テンプレートを使わない（Webの事例から作る）');
  assert.ok(/テンプレート\*：なし/.test(tpl().text.text));
  const btn = findEl(blocks, 'intent_0').e;
  job2 = JSON.parse(btn.value).j;
  interact({ type: 'block_actions', actions: [btn], container: { type: 'message', message_ts: ts, channel_id: 'C1' }, message: { blocks } });
  env.runWorker();
  let job = JSON.parse(run(`JSON.stringify(Jobs.load(Registry.list()[0], '${job2}'))`));
  assert.strictEqual(job.step, 'await_doc', job.lastError);
  assert.strictEqual(job.mode, 'web');
  assert.ok(/Webの公開事例から構成案を作り/.test(JSON.stringify(job.digestBlocks)));
  interact({ type: 'block_actions', actions: [findEl(job.digestBlocks, 'doc_yes').e], container: { type: 'message', message_ts: job.digestTs, channel_id: 'C1' }, message: { blocks: job.digestBlocks } });
  env.runWorker();
  job = JSON.parse(run(`JSON.stringify(Jobs.load(Registry.list()[0], '${job2}'))`));
  assert.strictEqual(job.step, 'await_template_ok', job.lastError);
  const prop = lastCall('chat.postMessage', c => /tpl_save/.test(c.params.blocks || ''));
  const pb = blocksOf(prop);
  assert.deepStrictEqual(checkBlocks(pb, 'message'), []);
  assert.ok(/文書の特徴[\s\S]*APIの契約/.test(JSON.stringify(pb)));
});

step('テンプレートの保存先：フォルダを選び、新しいフォルダを作って保存 → 文書も完成', () => {
  const job = JSON.parse(run(`JSON.stringify(Jobs.load(Registry.list()[0], '${job2}'))`));
  const btn = findEl(job.proposalBlocks, 'tpl_save').e;
  interact({ type: 'block_actions', trigger_id: 'tt2', actions: [btn], container: { type: 'message', message_ts: job.proposalTs, channel_id: 'C1' }, message: { blocks: job.proposalBlocks } });
  const view = env.lastView();
  assert.deepStrictEqual(checkBlocks(view.blocks, 'modal'), []);
  const sel = view.blocks.find(b => b.block_id === 'folder').element;
  const rootKey = sel.option_groups[0].options[0].value;
  // 同名チェック
  // 同じ名前のテンプレートがあると、ワーカーが知らせて、選び直せる状態のままにする
  const mark = slackCalls.length;
  assert.ok(env.isAck(submit(view, { folder: { type: 'static_select', selected_option: { value: rootKey } }, fname: '要件定義書' })));
  env.runWorker();
  assert.ok(slackCalls.slice(mark).some(c => /同じ名前のテンプレート/.test(c.params.text || '')), '同じ名前のテンプレート');
  assert.strictEqual(JSON.parse(run(`JSON.stringify(Jobs.load(Registry.list()[0], '${job2}'))`)).step, 'await_template_ok');
  assert.ok(env.isAck(submit(view, { folder: { type: 'static_select', selected_option: { value: rootKey } }, newdir: '設計', fname: 'API設計書' })));
  env.runWorker();
  const saved = env.findPath(tplStore.getId(), '設計/API設計書.md');
  assert.ok(saved);
  const parsed = JSON.parse(run(`JSON.stringify(Templates.parse(${JSON.stringify(saved.content)}))`));
  assert.strictEqual(parsed.name, 'API設計書');
  assert.deepStrictEqual(parsed.chapters.map(c => c.title), ['1. 概要', '2. エンドポイント一覧', '3. エラー']);
  assert.ok(/created: \d{4}-\d{2}-\d{2} Webの公開事例から作成/.test(saved.content));
  assert.ok(/example.com\/oas/.test(saved.content));
  const j = JSON.parse(run(`JSON.stringify(Jobs.load(Registry.list()[0], '${job2}'))`));
  assert.strictEqual(j.step, 'await_approval', j.lastError);
  const idx = JSON.parse(run(`JSON.stringify(ProjectIndex.refresh(Registry.list()[0]))`));
  assert.ok(idx.templates.items.some(t => t.label === '設計 / API設計書'), '次回から一覧に出る');
  assert.ok(idx.templates.folders.includes('設計'));
});

step('次回は追加したテンプレートが候補に出る', () => {
  const items = JSON.parse(run(`JSON.stringify(Templates.rank(ProjectIndex.cached(Registry.list()[0]).templates.items, 'API仕様をまとめて').map(t=>t.name))`));
  assert.strictEqual(items[0], 'API設計書');
});

step('複数案件：どの案件か確認 → 選ぶと確認を消して、選択画面を新しく出す', () => {
  run(`Registry.create({name:'別案件', sources:[], templateStore:null, channels:['C9']})`);
  const before = slackCalls.length;
  post({ type: 'event_callback', token: 'dummy-verification-token', team_id: 'T1', event_id: 'E4', event: { type: 'app_mention', user: 'U1', channel: 'C1', ts: '444.4', text: '<@UBOT> 設計書を作って' } });
  const pick = slackCalls.slice(before).find(x => x.method === 'chat.postMessage');
  const blocks = blocksOf(pick);
  assert.deepStrictEqual(checkBlocks(blocks, 'message'), []);
  const btn = findEl(blocks, 'proj_pick_1').e;
  const mid = slackCalls.length;
  interact({ type: 'block_actions', actions: [btn], container: { type: 'message', message_ts: '5000', channel_id: 'C1', is_ephemeral: true }, message: { blocks }, response_url: 'https://hooks/pick' });
  env.runWorker();
  const after = slackCalls.slice(mid);
  assert.ok(after.some(x => x.method === 'response_url' && x.params.delete_original), '確認メッセージを消す');
  const posted = after.filter(x => x.method === 'chat.postMessage')[0];
  assert.ok(posted && posted.params.thread_ts === '444.4', '新しいメッセージとして、元のスレッドに出す');
  assert.ok(after.some(x => /chat\.(postMessage|update)/.test(x.method) && /テンプレート置き場が未設定/.test(x.params.blocks || '')), '選択画面になる');
  // 名前を含めれば確認なし／チャンネル指定でも確認なし
  assert.strictEqual(JSON.parse(run(`JSON.stringify(resolveProjects_('別案件の設計書', 'C1').map(p=>p.name))`))[0], '別案件');
  assert.strictEqual(JSON.parse(run(`JSON.stringify(resolveProjects_('設計書', 'C9').map(p=>p.name))`))[0], '別案件');
});

step('スラッシュコマンド：空ならメニュー（一時メッセージ）', () => {
  const r = run(`doPost(${JSON.stringify({ parameter: { command: '/docbot', text: '', token: 'dummy-verification-token', team_id: 'T1', user_id: 'U1', channel_id: 'C1' } })})`);
  const body = JSON.parse(r.body);
  assert.strictEqual(body.response_type, 'ephemeral');
  assert.deepStrictEqual(checkBlocks(body.blocks, 'message'), []);
  const bad = run(`doPost(${JSON.stringify({ parameter: { command: '/docbot', text: '', token: 'wrong', user_id: 'U1' } })})`);
  assert.strictEqual(bad.body, '');
});

step('置き場の削除とURL判定', () => {
  const cases = {
    'https://github.com/acme/app': { type: 'github', owner: 'acme', repo: 'app', branch: '', basePath: '' },
    'https://github.com/acme/app/tree/develop/docs/設計': { type: 'github', branch: 'develop', basePath: 'docs/設計' },
    'https://github.com/acme/app.git': { type: 'github', repo: 'app' },
    'git@github.com:acme/app.git': { type: 'github', repo: 'app' },
    'https://drive.google.com/drive/u/0/folders/1AbCdEfGhIjKlMn': { type: 'drive', folderId: '1AbCdEfGhIjKlMn' },
  };
  Object.entries(cases).forEach(([url, exp]) => {
    const r = JSON.parse(run(`JSON.stringify(Locations.parse(${JSON.stringify(url)}))`));
    Object.entries(exp).forEach(([k, v]) => assert.strictEqual(k === 'type' ? r.type : r.conf[k], v, url + ' ' + k));
  });
  ['https://www.notion.so/x-0123456789abcdef0123456789abcdef', 's3://bucket/x', 'https://docs.google.com/document/d/abc'].forEach(u => {
    assert.throws(() => run(`Locations.parse(${JSON.stringify(u)})`));
  });
  assert.strictEqual(run(`normalizeNewDir_(' 設計書 / 2026 ')`), '設計書/2026');
  ['a/../b', '.git', 'a:b'].forEach(x => assert.throws(() => run(`normalizeNewDir_(${JSON.stringify(x)})`)));
  const pj = JSON.parse(run(`JSON.stringify(Registry.list()[0])`));
  interact({ type: 'block_actions', actions: [{ action_id: 'loc_menu', selected_option: { value: JSON.stringify({ p: pj.id, a: 'remove', l: pj.sources[0].id }) } }], view: { type: 'home' } });
  const after = JSON.parse(run(`JSON.stringify(Registry.list()[0])`));
  assert.strictEqual(after.sources.length, 0);
  assert.strictEqual(after.outputSourceId, null);
});

step('サンプルテンプレートがすべて正しく読める', () => {
  const r = JSON.parse(run(`JSON.stringify(sampleTemplates_().filter(f=>!/^_/.test(f.path)).map(f=>{const t=Templates.parse(f.content);return {n:t.name,c:t.chapters.length,f:!!t.features,k:!!t.checklist,a:t.aliases.length}}))`));
  r.forEach(t => { assert.ok(t.n && t.c >= 7 && t.f && t.k && t.a >= 2, JSON.stringify(t)); });
  // 章構成が無い（## 見出しだけの）古い形式も読める
  const old = JSON.parse(run(`JSON.stringify(Templates.parse('# 議事録\\n## 日時\\nいつ\\n## 決定事項\\nなに'))`));
  assert.deepStrictEqual(old.chapters.map(c => c.title), ['日時', '決定事項']);
});

step('想定外のエラーが記録されていない', () => {
  assert.deepStrictEqual(ctx.__errors, []);
});

console.log(failures ? `\n${failures} 件失敗` : '\nすべて成功');
process.exit(failures ? 1 : 0);

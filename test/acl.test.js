// アクセス制限：Slack画面で制限を登録（ユーザーグループ）→ 見えるフォルダ・検索範囲・保存先・監査ログ
const assert = require('assert');
const { makeEnv, checkBlocks } = require('./harness');
const env = makeEnv(process.argv[2]);
const { ctx, run, slackCalls } = env;
let failures = 0;
const step = (name, fn) => { try { fn(); console.log('✓', name); } catch (e) { failures++; console.log('✗', name, '\n   ', e.stack.split('\n').slice(0, 4).join('\n    ')); } };

env.props.script.SLACK_BOT_TOKEN = 'dummy-slack-bot-token';
env.props.script.SLACK_VERIFICATION_TOKEN = 'dummy-verification-token';
env.props.script.GEMINI_API_KEY = 'dummy-gemini-key';
env.props.script.ADMIN_USER_IDS = 'UADMIN';

// Slack：ユーザーグループ @dev（メンバーは U2 だけ）
ctx.__slackHook = (method, params) => {
  if (method === 'usergroups.list') return { ok: true, usergroups: [{ id: 'S1', handle: 'dev', name: '開発' }, { id: 'S9', handle: 'old', name: '旧', date_delete: 1 }] };
  if (method === 'usergroups.users.list') return { ok: true, users: params.usergroup === 'S1' ? ['U2'] : [] };
};
ctx.__llm = req => {
  if (/選択肢を3つ/.test(req.system)) return { text: JSON.stringify({ options: [{ label: '設計のまとめ', desc: 'まとめる', request: '設計をまとめて', kind: 'generate' }, { label: '原文', desc: '引用', request: '原文を見せて', kind: 'quote' }, { label: '一覧', desc: '一覧', request: '一覧にして', kind: 'generate' }], template: { id: null, reason: 'テンプレートがないため' } }), references: [] };
  if (/資料係です。依頼に対して/.test(req.system)) return { text: '<summary>要約</summary><body>- 要約</body>', references: [] };
  if (/受付担当/.test(req.system)) return { text: '{"document_title":"設計まとめ","focus":"","search_keywords":["可用性"],"web_query":"q","new_template":{"name":"設計まとめ"}}', references: [] };
  if (/文書の特徴」を抜き出して/.test(req.system)) return { text: '<template>\n---\nname: 設計まとめ\n---\n# 設計まとめ\n## 文書の特徴\n- x\n## 章構成\n### 1. 概要\nx\n## チェックリスト\n- y\n</template>', references: [] };
  return { text: '## 1. 概要\n本文', references: [] };
};
run('LLM.call = req => __llm(req);');

const src = env.folder('src');
const docs = env.folder('docs', src.getId());
const secret = env.folder('設計', docs.getId());
env.folder('公開', docs.getId());
env.file(docs.getId(), 'arch.md', '可用性 99.9%');
env.file(secret.getId(), 'secret.md', '可用性 秘密の設計');
const project = JSON.parse(run(`JSON.stringify(Registry.create({ name: 'P', sources: [{ id: 'l00000001', type: 'drive', conf: { folderId: '${src.getId()}' }, label: 'src', status: 'ok' }], outputSourceId: 'l00000001' }))`));
run(`ProjectIndex.refresh(Registry.list()[0])`);

const post = body => run(`doPost(${JSON.stringify({ postData: { contents: JSON.stringify(body) }, parameter: {} })})`);
const interact = (user, payload) => run(`doPost(${JSON.stringify({ parameter: { payload: JSON.stringify(Object.assign({ token: 'dummy-verification-token', team: { id: 'T1' }, user: { id: user } }, payload)) } })})`);
const lastCall = (method, pred) => slackCalls.filter(c => c.method === method && (!pred || pred(c))).slice(-1)[0];
let ev = 0;
const ask = (user, channel, text) => {
  const before = slackCalls.length;
  post({ type: 'event_callback', token: 'dummy-verification-token', team_id: 'T1', event_id: 'A' + (++ev), event: { type: channel[0] === 'D' ? 'message' : 'app_mention', channel_type: channel[0] === 'D' ? 'im' : 'channel', user, channel, ts: ev + '.0', text } });
  env.runWorker(); // 受付（3つの選択肢）はワーカーで
  const c = slackCalls.slice(before).filter(x => x.method === 'chat.update' && /intent_0/.test(x.params.blocks || '')).slice(-1)[0];
  return { call: c, blocks: JSON.parse(c.params.blocks), ts: c.params.ts, user, channel };
};
const findEl = (blocks, id) => blocks.flatMap(b => (b.elements || []).concat(b.accessory ? [b.accessory] : [])).find(e => e.action_id === id);
/** 「⚙️ 変更する」→ 検索の設定モーダル */
const openScope = (user, sel) => {
  interact(user, { type: 'block_actions', trigger_id: 't', actions: [findEl(sel.blocks, 'scope_open')], container: { type: 'message', message_ts: '900', channel_id: sel.channel }, message: { blocks: sel.blocks } });
  return env.lastView();
};
const scopeLabels = sel => { const b = openScope(sel.user, sel).blocks.find(x => x.block_id === 'scope'); return b ? b.element.option_groups.flatMap(g => g.options.map(o => o.text.text)) : []; };
/** 検索の設定モーダルでフォルダを選んで「決定」する（レスポンスの本文を返す） */
const setScope = (user, sel, labels) => {
  const view = openScope(sel.user, sel); // 画面を開くのは依頼者（選択肢は依頼者に見えるもの）
  const opts = view.blocks.find(x => x.block_id === 'scope').element.option_groups.flatMap(g => g.options).filter(o => labels.includes(o.text.text));
  const values = { scope: { v: { type: 'multi_static_select', selected_options: opts } }, web: { v: { type: 'checkboxes', selected_options: [] } } };
  return interact(user, { type: 'view_submission', view: Object.assign({}, view, { state: { values } }) }).body;
};
const loadJob = id => JSON.parse(run(`JSON.stringify(Jobs.load(Registry.list()[0], '${id}'))`));
const clickWeb = (user, sel, channel, labels) => {
  if (labels.length) assert.strictEqual(JSON.parse(setScope(sel.user, sel, labels)).response_action, 'update', '依頼者が検索の設定を決める');
  const btn = findEl(sel.blocks, 'intent_0');
  const before = slackCalls.length;
  interact(user, { type: 'block_actions', actions: [btn], container: { type: 'message', message_ts: '900', channel_id: channel }, message: { blocks: sel.blocks }, response_url: 'https://hooks/r' });
  return { jobId: JSON.parse(btn.value).j, calls: slackCalls.slice(before) };
};

step('管理者以外はアクセス制限を追加できない', () => {
  const before = slackCalls.length;
  interact('U1', { type: 'block_actions', trigger_id: 't', actions: [{ action_id: 'acl_add', value: JSON.stringify({ p: project.id }) }], view: { type: 'home' } });
  assert.ok(slackCalls.slice(before).some(c => c.method === 'chat.postMessage' && /管理者だけ/.test(c.params.text)));
  assert.ok(!slackCalls.slice(before).some(c => c.method === 'views.open'));
});

step('管理者がSlack画面で制限を追加（フォルダ docs/設計・グループ @dev・チャンネル C7・保存も制限）', () => {
  interact('UADMIN', { type: 'block_actions', trigger_id: 't', actions: [{ action_id: 'acl_add', value: JSON.stringify({ p: project.id }) }], view: { type: 'home' } });
  assert.ok(lastCall('views.open'), '読み込み中で先に開く');
  const view = JSON.parse(lastCall('views.update').params.view);
  assert.deepStrictEqual(checkBlocks(view.blocks, 'modal'), []);
  const folder = view.blocks.find(b => b.block_id === 'folder').element;
  const opt = folder.option_groups[0].options.find(o => o.text.text === 'docs/設計');
  const groups = view.blocks.find(b => b.block_id === 'groups').element.options;
  assert.deepStrictEqual(groups.map(o => o.text.text), ['@dev（開発）'], '削除済みのグループは出さない');
  const values = {
    folder: { v: { type: 'static_select', selected_option: opt } },
    users: { v: { type: 'multi_users_select', selected_users: [] } },
    groups: { v: { type: 'multi_static_select', selected_options: [groups[0]] } },
    channels: { v: { type: 'multi_conversations_select', selected_conversations: ['C7'] } },
    opts: { v: { type: 'checkboxes', selected_options: [{ value: 'write' }] } },
  };
  // ユーザーもグループも無いとエラー
  const bad = JSON.parse(interact('UADMIN', { type: 'view_submission', view: Object.assign({}, view, { state: { values: Object.assign({}, values, { groups: { v: { selected_options: [] } } }) } }) }).body);
  assert.ok(bad.errors.users);
  assert.ok(env.isAck(interact('UADMIN', { type: 'view_submission', view: Object.assign({}, view, { state: { values } }) })));
  env.runWorker(); // 表への書き込みはワーカーで
  assert.ok(slackCalls.some(c => c.params.channel === 'UADMIN' && /アクセス制限を保存しました/.test(c.params.text || '')), '保存したら知らせる');
  const rules = JSON.parse(run(`JSON.stringify(Acl.rules('${project.id}'))`));
  assert.deepStrictEqual(rules.map(r => [r.p, r.groups[0].handle, r.channels[0], r.write]), [['docs/設計', 'dev', 'C7', true]]);
  assert.ok(ctx.__auditRows.some(r => r[3] === 'アクセス制限の追加' && /docs\/設計/.test(r[4])));
  const home = JSON.parse(lastCall('views.publish', c => c.params.user_id === 'UADMIN').params.view);
  assert.ok(/🔒 \*Google Drive：src › docs\/設計\*/.test(JSON.stringify(home)), 'ホームに制限が出る');
  assert.deepStrictEqual(checkBlocks(home.blocks, 'home'), []);
});

step('許可されていない人には、制限付きフォルダが選択肢に出ない', () => {
  const sel = ask('U1', 'C7', '<@UBOT> 設計をまとめて');
  assert.ok(!scopeLabels(sel).some(l => /設計/.test(l)), scopeLabels(sel).join(','));
  assert.ok(/選べないフォルダがあります/.test(sel.call.params.blocks));
});

step('許可された人でも、指定外のチャンネルでは出ない／指定チャンネル・DMでは🔒付きで出る', () => {
  assert.ok(!scopeLabels(ask('U2', 'C1', '<@UBOT> 設計')).some(l => /設計/.test(l)));
  assert.ok(scopeLabels(ask('U2', 'C7', '<@UBOT> 設計')).includes('🔒 docs/設計'));
  assert.ok(scopeLabels(ask('U2', 'D2', '設計')).includes('🔒 docs/設計'));
});

step('「全体」で検索しても、許可されていない人の検索結果に制限付きフォルダの中身は入らない', () => {
  const sel = ask('U1', 'C1', '<@UBOT> 可用性');
  const { jobId } = clickWeb('U1', sel, 'C1', []);
  env.runWorker();
  const j = loadJob(jobId);
  assert.strictEqual(j.step, 'await_doc', j.lastError);
  assert.ok(j.context.length >= 1 && !j.context.some(c => /設計/.test(c.path)), j.context.map(c => c.path).join(','));
  assert.deepStrictEqual(j.usedRules, []);
});

let allowedJob;
step('他人の画面で制限付きフォルダを選んでも、許可のない人が押すと拒否して記録', () => {
  const sel = ask('U2', 'C7', '<@UBOT> 設計の可用性');
  // 許可のない人は、検索の設定で制限付きフォルダを選べない
  const bad = JSON.parse(setScope('U1', sel, ['🔒 docs/設計']));
  assert.ok(bad.response_action === 'errors' && /選べません：権限がありません/.test(bad.errors.scope), JSON.stringify(bad));
  // 依頼者（許可あり）が選んだあとで、許可のない人がボタンを押しても断る
  const r = clickWeb('U1', sel, 'C7', ['🔒 docs/設計']);
  const msg = r.calls.find(c => c.method === 'response_url');
  assert.ok(msg && /検索できません：権限がありません/.test(msg.params.text), JSON.stringify(r.calls.map(c => c.method)));
  assert.strictEqual(loadJob(r.jobId).step, 'await_intent', '先に進まない');
  assert.ok(ctx.__auditRows.some(x => x[3] === '制限付きフォルダの検索' && x[5] === '拒否' && x[1] === 'U1'));
  // 許可された本人が押せば進む
  const ok = clickWeb('U2', sel, 'C7', []);
  env.runWorker();
  const j = loadJob(ok.jobId);
  assert.ok(j.context.some(c => /secret\.md/.test(c.path)), '制限付きフォルダの中身を使える');
  assert.strictEqual(j.usedRules.length, 1);
  assert.ok(ctx.__auditRows.some(x => x[3] === '制限付きフォルダの検索' && x[5] === '許可' && x[1] === 'U2'));
  allowedJob = j;
});

step('制限付きフォルダの内容を使った文書は、同じ制限のフォルダの中にしか保存できない', () => {
  const j0 = allowedJob;
  // 要約 →「ドキュメントを生成する」→ テンプレート案 →「追加せずに作成」
  const yes = j0.digestBlocks.flatMap(b => b.elements || []).find(e => e.action_id === 'doc_yes');
  interact('U2', { type: 'block_actions', actions: [yes], container: { type: 'message', message_ts: j0.digestTs, channel_id: 'C7' }, message: { blocks: j0.digestBlocks } });
  env.runWorker();
  const j1 = loadJob(j0.id);
  assert.strictEqual(j1.step, 'await_template_ok', j1.lastError);
  const okBtn = j1.proposalBlocks.flatMap(b => b.elements || []).find(e => e.action_id === 'tpl_ok');
  interact('U2', { type: 'block_actions', actions: [okBtn], container: { type: 'message', message_ts: j1.proposalTs, channel_id: 'C7' }, message: { blocks: j1.proposalBlocks } });
  env.runWorker();
  const j = loadJob(j0.id);
  assert.strictEqual(j.step, 'await_approval', j.lastError);
  const btn = j.resultBlocks.flatMap(b => b.elements || []).find(e => e.action_id === 'place_open');
  interact('U2', { type: 'block_actions', trigger_id: 't', actions: [btn], container: { type: 'message', message_ts: j.resultTs, channel_id: 'C7' }, message: { blocks: j.resultBlocks } });
  const view = env.lastView();
  const labels = view.blocks.find(b => b.block_id === 'folder').element.option_groups.flatMap(g => g.options.map(o => o.text.text));
  assert.deepStrictEqual(labels, ['🔒 docs/設計'], labels.join(','));
  // 許可のない人は保存先を開けない
  const before = slackCalls.length;
  interact('U1', { type: 'block_actions', trigger_id: 't', actions: [btn], container: { type: 'message', message_ts: j.resultTs, channel_id: 'C7' }, message: { blocks: j.resultBlocks }, response_url: 'https://hooks/z' });
  assert.ok(slackCalls.slice(before).some(c => c.method === 'views.update' && /保存できるフォルダがありません/.test(c.params.view)), 'モーダルの中で知らせる');
});

step('管理者（ADMIN_USER_IDS）はどこでも使える', () => {
  assert.strictEqual(run(`Acl.canRead(Acl.rules('${project.id}'), 'UADMIN', 'C1', 'l00000001', 'docs/設計/x.md').ok`), false, '管理者でもチャンネルの制限は効く');
  assert.strictEqual(run(`Acl.canRead(Acl.rules('${project.id}'), 'UADMIN', 'D9', 'l00000001', 'docs/設計/x.md').ok`), true);
});

step('ソース置き場を削除すると、その置き場の制限も消える', () => {
  interact('UADMIN', { type: 'block_actions', actions: [{ action_id: 'loc_menu', selected_option: { value: JSON.stringify({ p: project.id, a: 'remove', l: 'l00000001' }) } }], view: { type: 'home' } });
  assert.strictEqual(run(`Acl.rules('${project.id}').length`), 0);
});

step('想定外のエラーが記録されていない', () => { assert.deepStrictEqual(ctx.__errors, []); });

console.log(failures ? `\n${failures} 件失敗` : '\nすべて成功');
process.exit(failures ? 1 : 0);

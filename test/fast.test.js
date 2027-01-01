// Slackの3秒制限：モーダルの送信では Drive・スプレッドシートを開かず、Slack API も呼ばない（すぐ「受け付けました」を返す）。
// モーダルを開くボタンでは、重い読み込みより先にモーダルを開く。
const assert = require('assert');
const { makeEnv } = require('./harness');
const env = makeEnv(process.argv[2]);
const { ctx, run, slackCalls } = env;
let failures = 0;
const step = (name, fn) => { try { fn(); console.log('✓', name); } catch (e) { failures++; console.log('✗', name, '\n   ', e.stack.split('\n').slice(0, 3).join('\n    ')); } };

env.props.script.SLACK_BOT_TOKEN = 'dummy-slack-bot-token';
env.props.script.SLACK_VERIFICATION_TOKEN = 'dummy-verification-token';
env.props.script.ADMIN_USER_IDS = 'UADMIN';
const src = env.folder('src');
const project = JSON.parse(run(`JSON.stringify(Registry.create({ name: 'P', sources: [{ id: 'l00000001', type: 'drive', conf: { folderId: '${src.getId()}' }, label: 'src', status: 'ok' }] }))`));
run(`ProjectIndex.refresh(Registry.list()[0])`);
run(`CacheService.getScriptCache().put('${'acl_all_v2'}', JSON.stringify({ rules: [], problems: [], at: 0 }), 600)`);
const out = env.file(env.folder('out').getId(), 'T.md', '# T');
const job = JSON.parse(run(`JSON.stringify(Jobs.create(Registry.list()[0], { kind: 'doc', step: 'await_approval', request: 'x', user: 'U1', channel: 'C1', plan: { document_title: 'T' }, folders: [{ k: 'a', l: 'l00000001', p: '' }], resultBlocks: [], outputFileId: '${out.getId()}' }))`));

/** 送信を1回行い、その間の Drive・表の操作と Slack API の呼び出しを数える */
const measure = (callback, values, meta) => {
  const ops0 = ctx.__ops, calls0 = slackCalls.length;
  const view = { callback_id: callback, private_metadata: JSON.stringify(meta), blocks: Object.keys(values).map(k => ({ type: 'input', block_id: k })), state: { values } };
  const res = run(`doPost(${JSON.stringify({ parameter: { payload: JSON.stringify({ type: 'view_submission', token: 'dummy-verification-token', team: { id: 'T1' }, user: { id: 'UADMIN' }, view }) } })})`);
  return { res, ops: ctx.__ops - ops0, calls: slackCalls.slice(calls0).map(c => c.method) };
};
const meta = { p: project.id, j: job.id, ts: '100', ch: 'C1' };
const sel = v => ({ v: { type: 'static_select', selected_option: { value: v } } });
const txt = v => ({ v: { type: 'plain_text_input', value: v } });
const cases = [
  ['生成物の保存先（save_place）', 'save_place', { folder: sel('l00000001|'), newdir: txt('新規'), fname: txt('a') }],
  ['テンプレートの保存先（save_template）', 'save_template', { folder: sel('l00000001|'), newdir: txt(''), fname: txt('t') }],
  ['ZIPの配置先（save_zip）', 'save_zip', { folder: sel('l00000001|'), newdir: txt(''), policy: sel('rename') }],
  ['検索の設定（scope_save）', 'scope_save', { scope: { v: { type: 'multi_static_select', selected_options: [{ value: 'l00000001|docs' }] } }, web: { v: { type: 'checkboxes', selected_options: [] } } }],
  ['アクセス制限（acl_save）', 'acl_save', { folder: sel('l00000001|docs'), users: { v: { type: 'multi_users_select', selected_users: ['U2'] } }, channels: { v: { type: 'multi_conversations_select', selected_conversations: [] } } }],
  ['案件の編集（proj_edit）', 'proj_edit', { name: txt('P2'), channels: { v: { type: 'multi_conversations_select', selected_conversations: [] } } }],
];
cases.forEach(([label, cb, values]) => {
  step(`送信がすぐ終わる：${label}`, () => {
    const m = measure(cb, values, meta);
    assert.ok(env.isAck(m.res), m.res.body);
    assert.strictEqual(m.ops, 0, 'Drive・スプレッドシートを開かない');
    assert.deepStrictEqual(m.calls, [], 'Slack API を呼ばない');
  });
});

step('入力ミスはその場でモーダルに出す（新しいフォルダ名）', () => {
  const m = measure('save_place', { folder: sel('l00000001|'), newdir: txt('../x'), fname: txt('a') }, meta);
  assert.strictEqual(JSON.parse(m.res.body).response_action, 'errors');
});

step('送信の続きはワーカーが行う（保存先が決まり、配置へ進む）', () => {
  env.runWorker();
  const j = JSON.parse(run(`JSON.stringify(Jobs.load(Registry.list()[0], '${job.id}'))`));
  assert.strictEqual(j.step, 'done', j.lastError);
  assert.ok(env.findPath(src.getId(), '新規/a.md'), 'ソース置き場に配置');
  assert.strictEqual(j.target.path, '新規/a.md');
});

step('モーダルを開くボタンは、ジョブを読む前にモーダルを開く', () => {
  const j2 = JSON.parse(run(`JSON.stringify(Jobs.create(Registry.list()[0], { kind: 'doc', step: 'await_template', request: 'x', user: 'U1', channel: 'C1', folders: [], tplItems: [] }))`));
  const calls0 = slackCalls.length;
  const ops0 = ctx.__ops;
  run(`doPost(${JSON.stringify({ parameter: { payload: JSON.stringify({ type: 'block_actions', token: 'dummy-verification-token', team: { id: 'T1' }, user: { id: 'U1' }, trigger_id: 't', container: { type: 'message', message_ts: '5', channel_id: 'C1' }, actions: [{ action_id: 'scope_open', value: JSON.stringify({ p: project.id, j: j2.id }) }] }) } })})`);
  const calls = slackCalls.slice(calls0);
  assert.deepStrictEqual(calls.map(c => c.method), ['views.open', 'views.update']);
  assert.strictEqual(calls[0].ops - ops0, 0, 'views.open の前に Drive を開かない');
});

step('想定外のエラーが記録されていない', () => { assert.deepStrictEqual(ctx.__errors, [], ctx.__errors.join("\n")); });
console.log(failures ? `\n${failures} 件失敗` : '\nすべて成功');
process.exit(failures ? 1 : 0);

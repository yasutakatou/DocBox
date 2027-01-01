// アクセス制限の表（スプレッドシートが正本）：移行・表での直接編集・状態欄・入力ミス時の安全側の扱い・通知・監査ログ
const assert = require('assert');
const { makeEnv, checkBlocks } = require('./harness');
const env = makeEnv(process.argv[2]);
const { ctx, run, slackCalls } = env;
let failures = 0;
const step = (name, fn) => { try { fn(); console.log('✓', name); } catch (e) { failures++; console.log('✗', name, '\n   ', e.stack.split('\n').slice(0, 4).join('\n    ')); } };

env.props.script.SLACK_BOT_TOKEN = 'dummy-slack-bot-token';
env.props.script.SLACK_VERIFICATION_TOKEN = 'dummy-verification-token';
env.props.script.ADMIN_USER_IDS = 'UADMIN';
ctx.__slackHook = (method, p) => {
  if (method === 'usergroups.list') return { ok: true, usergroups: [{ id: 'S1', handle: 'dev', name: '開発' }] };
  if (method === 'usergroups.users.list') return { ok: true, users: p.usergroup === 'S1' ? ['U4'] : [] };
  if (method === 'users.info') return { ok: true, user: { name: p.user, profile: { display_name: { U2: '花子', U3: '太郎', UADMIN: '管理者' }[p.user] || '', email: p.user === 'UADMIN' ? 'admin@example.com' : '' } } };
  if (method === 'users.lookupByEmail') { if (p.email === 'taro@example.com') return { ok: true, user: { id: 'U3' } }; const e = new Error('users_not_found'); e.slackError = 'users_not_found'; throw e; }
  if (method === 'conversations.list') return { ok: true, channels: [{ id: 'C7', name: 'proj-secret' }] };
};

const src = env.folder('src');
const project = JSON.parse(run(`JSON.stringify(Registry.create({ name: 'P', sources: [{ id: 'l00000001', type: 'drive', conf: { folderId: '${src.getId()}' }, label: 'src', status: 'ok' }] }))`));
const pid = project.id;
const sheet = () => { const id = run(`Store.get('ACL_SHEET_ID')`); return ctx.__sheets[id].getSheetByName('アクセス制限'); };
const rows = () => sheet().data.slice(1).filter(r => r && r.some(v => v !== '' && v !== undefined));
const rules = () => JSON.parse(run(`JSON.stringify(Acl.rules('${pid}'))`));
const canRead = (u, ch, path) => run(`Acl.canRead(Acl.rules('${pid}'), '${u}', '${ch}', 'l00000001', '${path}').ok`);
const maintain = () => run('AclStore.maintain()');

step('以前の保存場所のルールを表へ移し、管理者に編集権限を付ける', () => {
  run(`Store.setJson('ACL_${pid}', { rules: [{ id: 'old', l: 'l00000001', p: 'docs/旧', users: ['U2'], groups: [], channels: [], write: false }] })`);
  const rs = rules();
  assert.deepStrictEqual(rs.map(r => [r.p, r.users[0]]), [['docs/旧', 'U2']]);
  assert.strictEqual(run(`Store.get('ACL_${pid}')`), null, '古いキーは消す');
  assert.strictEqual(rows()[0][7], '以前の設定から移行');
  const ss = ctx.__sheets[run(`Store.get('ACL_SHEET_ID')`)];
  assert.deepStrictEqual(ss.editors, ['admin@example.com']);
  assert.ok(ss.getSheetByName('使い方'), '使い方のシート');
  assert.strictEqual(sheet().data[0][0], '案件');
});

step('表に直接行を書く（メールアドレス・@グループ・#チャンネル）→ 読み直すと反映、状態とIDを記入、見やすい形に整える', () => {
  sheet().appendRow(['P', 'src', 'docs/公開', 'taro@example.com', '@dev', '#proj-secret', '○', '手で追加', '', '', '']);
  run('AclStore.invalidate()');
  maintain();
  const r = rules().find(x => x.p === 'docs/公開');
  assert.deepStrictEqual([r.users, r.groups.map(g => g.id), r.channels, r.write, r.failsafe], [['U3'], ['S1'], ['C7'], true, false]);
  const row = rows().find(x => x[2] === 'docs/公開');
  assert.strictEqual(row[3], '太郎 (U3)');
  assert.strictEqual(row[5], '#proj-secret (C7)');
  assert.strictEqual(row[8], 'OK');
  assert.deepStrictEqual([row[9], row[10]], [pid, 'l00000001']);
  assert.ok(ctx.__auditRows.some(x => x[3] === 'アクセス制限の追加（表）' && /docs\/公開/.test(x[4]) && x[1] === '表の編集'));
  assert.strictEqual(canRead('U3', 'C7', 'docs/公開/a.md'), true);
  assert.strictEqual(canRead('U4', 'C7', 'docs/公開/a.md'), true, 'グループのメンバー');
  assert.strictEqual(canRead('U2', 'C7', 'docs/公開/a.md'), false);
});

step('表のセルを書き換える → 変更として監査ログに残り、権限に反映', () => {
  const row = rows().find(x => x[2] === 'docs/公開');
  row[3] = row[3] + '\nU2';
  run('AclStore.invalidate()');
  maintain();
  assert.strictEqual(canRead('U2', 'C7', 'docs/公開/a.md'), true);
  assert.ok(ctx.__auditRows.some(x => x[3] === 'アクセス制限の変更（表）'));
  assert.strictEqual(rows().find(x => x[2] === 'docs/公開')[3], '太郎 (U3)\n花子 (U2)');
});

step('案件名を変えても、案件IDで行が外れない', () => {
  run(`Registry.update('${pid}', p => { p.name = 'P改'; })`);
  run('AclStore.invalidate()');
  assert.ok(rules().some(r => r.p === 'docs/公開' && !r.failsafe));
});

step('入力ミス（案件名の誤り）の行は、すべての案件の同じフォルダを管理者だけにし、状態欄と管理者へのDMで知らせる', () => {
  sheet().appendRow(['Pp', 'src', 'docs/極秘', 'U2', '', '', '', '', '', '', '']);
  run('AclStore.invalidate()');
  const before = slackCalls.length;
  maintain();
  const r = rules().find(x => x.p === 'docs/極秘');
  assert.ok(r.failsafe && r.pid === '*' && r.l === '*');
  assert.strictEqual(canRead('U2', 'D1', 'docs/極秘/x.md'), false, '書いた人にも開けない（安全側）');
  assert.strictEqual(canRead('UADMIN', 'D1', 'docs/極秘/x.md'), true, '管理者は使える');
  assert.ok(/⚠️ 案件「Pp」が見つかりません → 管理者だけが使える状態にしています/.test(rows().find(x => x[2] === 'docs/極秘')[8]));
  const dm = slackCalls.slice(before).filter(c => c.method === 'chat.postMessage' && c.params.channel === 'UADMIN');
  assert.strictEqual(dm.length, 1);
  assert.ok(/行目：案件「Pp」が見つかりません/.test(dm[0].params.text) && /spreadsheets/.test(dm[0].params.text));
  const again = slackCalls.length;
  maintain();
  assert.strictEqual(slackCalls.slice(again).filter(c => c.params.channel === 'UADMIN').length, 0, '同じ内容は繰り返し知らせない');
  // ホームタブにも ⚠️ として出る
  run(`publishHome_('UADMIN')`);
  const home = JSON.parse(slackCalls.filter(c => c.method === 'views.publish').slice(-1)[0].params.view);
  assert.deepStrictEqual(checkBlocks(home.blocks, 'home'), []);
  const txt = JSON.stringify(home);
  assert.ok(/読めない行のため、管理者だけが使える状態/.test(txt) && /acl_sheet/.test(txt), '表へのリンクと警告');
});

step('同じフォルダの行が2つあると、どちらも管理者だけにする', () => {
  sheet().appendRow(['P改', 'src', 'docs/公開', 'U9', '', '', '', '', '', '', '']);
  run('AclStore.invalidate()');
  const dup = rules().filter(x => x.p === 'docs/公開');
  assert.strictEqual(dup.length, 2);
  assert.ok(dup.every(x => x.failsafe && /同じフォルダの行が複数あります/.test(x.problems[0])));
  assert.strictEqual(canRead('U3', 'C7', 'docs/公開/a.md'), false);
  sheet().deleteRow(sheet().data.findIndex(x => x && x[3] === 'U9') + 1);
  run('AclStore.invalidate()');
  assert.strictEqual(canRead('U3', 'C7', 'docs/公開/a.md'), true, '重複を消すと戻る');
});

step('ユーザーの一部が読めなくても制限は外れない（読めた人だけ許可）', () => {
  sheet().appendRow(['P改', 'src', 'docs/人事', 'U2, nobody@example.com, 山田', '', '', '', '', '', '', '']);
  run('AclStore.invalidate()');
  const r = rules().find(x => x.p === 'docs/人事');
  assert.deepStrictEqual(r.users, ['U2']);
  assert.ok(!r.failsafe && r.problems.length === 2, JSON.stringify(r.problems));
  maintain();
  assert.strictEqual(rows().find(x => x[2] === 'docs/人事')[3], 'U2, nobody@example.com, 山田', '読めない値がある欄は書き換えない');
});

step('表を読めなくなったら、最後に読めた内容を使う／それも無ければ全体を管理者だけにする', () => {
  const id = run(`Store.get('ACL_SHEET_ID')`);
  ctx.__brokenSheets.push(id);
  run(`CacheService.getScriptCache().remove('acl_all_v2')`);
  assert.ok(rules().some(r => r.p === 'docs/公開'), '最後に読めた内容');
  run(`CacheService.getScriptCache().remove('acl_all_lkg_v2')`);
  assert.strictEqual(canRead('U3', 'C7', 'src/index.ts'), false, 'ルールの無いフォルダも管理者だけ');
  assert.strictEqual(canRead('UADMIN', 'D1', 'src/index.ts'), true);
  ctx.__brokenSheets.length = 0;
  run(`AclStore.invalidate()`);
  assert.strictEqual(canRead('U3', 'C7', 'src/index.ts'), true, '読めるようになれば戻る');
});

step('Slackの画面から解除すると、表の行も消える', () => {
  const r = rules().find(x => x.p === 'docs/人事');
  run(`doPost(${JSON.stringify({ parameter: { payload: JSON.stringify({ type: 'block_actions', token: 'dummy-verification-token', team: { id: 'T1' }, user: { id: 'UADMIN' }, view: { type: 'home' }, actions: [{ action_id: 'acl_menu', selected_option: { value: JSON.stringify({ p: pid, a: 'remove', r: r.id }) } }] }) } })})`);
  assert.ok(!rows().some(x => x[2] === 'docs/人事'));
  assert.ok(ctx.__auditRows.some(x => x[3] === 'アクセス制限の解除' && x[1] === 'UADMIN'));
  // Slackでの解除は「表の編集」として二重に記録しない
  const n = ctx.__auditRows.filter(x => x[3] === 'アクセス制限の解除（表）').length;
  maintain();
  assert.strictEqual(ctx.__auditRows.filter(x => x[3] === 'アクセス制限の解除（表）').length, n);
});

step('表から行を消すと、解除として監査ログに残る', () => {
  sheet().deleteRow(sheet().data.findIndex(x => x && x[2] === 'docs/旧') + 1);
  run('AclStore.invalidate()');
  maintain();
  assert.ok(ctx.__auditRows.some(x => x[3] === 'アクセス制限の解除（表）'));
  assert.ok(!rules().some(r => r.p === 'docs/旧'));
});

step('想定外のエラーが記録されていない', () => { assert.deepStrictEqual(ctx.__errors.filter(e => !/acl sheet/.test(e)), [], ctx.__errors.join('\n')); });

console.log(failures ? `\n${failures} 件失敗` : '\nすべて成功');
process.exit(failures ? 1 : 0);

// GitHubアダプタ：模擬のGitHub APIに対して、接続確認・フォルダ一覧・範囲指定検索・書き込み・テンプレート一覧を確かめる
const assert = require('assert');
const { makeEnv } = require('./harness');
const env = makeEnv(process.argv[2]);
const { ctx, run } = env;
let failures = 0;
const step = (name, fn) => { try { fn(); console.log('✓', name); } catch (e) { failures++; console.log('✗', name, '\n   ', e.stack.split('\n').slice(0, 4).join('\n    ')); } };

// 模擬リポジトリ acme/app（main）
const repo = {
  'design/docs/arch.md': '# 構成\n可用性 99.9%',
  'design/docs/api/users.md': 'users API availability',
  'design/src/main.ts': 'const availability = 1;',
  'design/.github/ci.yml': 'availability',
  'other/secret.md': '可用性 秘密',
  'tpl/要件定義書.md': '---\nname: 要件定義書\naliases: RD\n---\n# 要件定義書\n## 文書の特徴\n- 目的\n## 章構成\n### 1. はじめに\nx\n## チェックリスト\n- y',
  'tpl/_rules.md': '# ルール\n- 敬体',
  'tpl/設計/基本設計書.md': '# 基本設計書\n## 概要\nx\n## 画面\ny',
};
let commits = 0;
const blobs = {};
const res = (code, body) => ({ getResponseCode: () => code, getContentText: () => (typeof body === 'string' ? body : JSON.stringify(body)), getAllHeaders: () => ({}) });
ctx.__fetch = (url, p) => {
  const u = new URL(url);
  const m = (p.method || 'get').toLowerCase();
  if (u.host !== 'api.github.com') return res(200, '{}');
  if (p.headers.Authorization !== 'Bearer dummy-github-token') return res(401, { message: 'Bad credentials' });
  let path = decodeURIComponent(u.pathname);
  if (path === '/repos/acme/app') return res(200, { full_name: 'acme/app', default_branch: 'main', permissions: { push: true } });
  if (path === '/repos/acme/app/git/trees/main') {
    const dirs = new Set();
    Object.keys(repo).forEach(f => { const s = f.split('/'); for (let i = 1; i < s.length; i++) dirs.add(s.slice(0, i).join('/')); });
    return res(200, { tree: [...dirs].map(d => ({ path: d, type: 'tree' })).concat(Object.keys(repo).map(f => ({ path: f, type: 'blob', size: repo[f].length }))) });
  }
  if (path.startsWith('/repos/acme/app/contents/') && m === 'get') {
    const f = path.slice('/repos/acme/app/contents/'.length);
    return f in repo ? res(200, repo[f]) : res(404, { message: 'Not Found' });
  }
  if (path === '/search/code') {
    const q = u.searchParams.get('q');
    const kw = q.split(' ')[0];
    const pathQ = (q.match(/path:(\S+)/) || [])[1];
    return res(200, { items: Object.keys(repo).filter(f => repo[f].toLowerCase().includes(kw) && (!pathQ || f.startsWith(pathQ))).map(f => ({ path: f })) });
  }
  if (path === '/repos/acme/app/git/ref/heads/main') return res(200, { object: { sha: 'h1' } });
  if (path === '/repos/acme/app/git/commits/h1') return res(200, { tree: { sha: 't1' } });
  if (path === '/repos/acme/app/git/blobs' && m === 'post') {
    const b = JSON.parse(p.payload);
    const sha = 'b' + Object.keys(blobs).length;
    blobs[sha] = Buffer.from(b.content, b.encoding);
    return res(201, { sha });
  }
  if (path === '/repos/acme/app/git/trees' && m === 'post') {
    JSON.parse(p.payload).tree.forEach(t => { repo[t.path] = t.content !== undefined ? t.content : blobs[t.sha]; });
    return res(201, { sha: 't2' });
  }
  if (path === '/repos/acme/app/git/commits' && m === 'post') { commits++; return res(201, { sha: 'c2' }); }
  if (path === '/repos/acme/app/git/refs/heads/main' && m === 'patch') return res(200, {});
  return res(404, { message: 'unhandled ' + m + ' ' + path });
};

const mk = (url, token) => run(`(function(){ const b = Locations.build(${JSON.stringify(url)}, ${JSON.stringify(token || '')}); return JSON.stringify(b); })()`);

step('接続確認（トークン無し→既定トークン→不正トークン）', () => {
  const b = JSON.parse(mk('https://github.com/acme/app/tree/main/design'));
  const p = JSON.parse(run(`JSON.stringify(Registry.create({name:'G', sources:[${JSON.stringify(b.loc)}]}))`));
  assert.throws(() => run(`createAdapter_(Registry.get('${p.id}'), Registry.get('${p.id}').sources[0])`), /GITHUB_TOKEN/);
  env.props.script.GITHUB_TOKEN = 'dummy-github-token';
  const hc = JSON.parse(run(`JSON.stringify(createAdapter_(Registry.get('${p.id}'), Registry.get('${p.id}').sources[0]).healthCheck())`));
  assert.ok(hc.ok, JSON.stringify(hc));
  assert.strictEqual(hc.name, 'acme/app/design');
  run(`Registry.setSecret('${p.id}', Registry.get('${p.id}').sources[0].id, {token:'bad'})`);
  const bad = JSON.parse(run(`JSON.stringify(createAdapter_(Registry.get('${p.id}'), Registry.get('${p.id}').sources[0]).healthCheck())`));
  assert.ok(!bad.ok && /無効/.test(bad.detail));
  run(`Registry.setSecret('${p.id}', Registry.get('${p.id}').sources[0].id, null)`);
  env.pid = p.id;
});

const ad = `createAdapter_(Registry.get('${'PID'}'), Registry.get('${'PID'}').sources[0])`;
const A = () => ad.replace(/PID/g, env.pid);

step('フォルダ一覧：basePath配下だけ、隠しフォルダなし', () => {
  const f = JSON.parse(run(`JSON.stringify(${A()}.listFolders(3))`));
  assert.deepStrictEqual(f.sort(), ['docs', 'docs/api', 'src']);
});

step('範囲指定検索：docs だけ／全体でも basePath 外は出ない', () => {
  const inDocs = JSON.parse(run(`JSON.stringify(${A()}.search(['availability','可用性'], {within:['docs']}).map(h=>h.path))`));
  assert.deepStrictEqual(inDocs.sort(), ['docs/api/users.md', 'docs/arch.md']);
  const all = JSON.parse(run(`JSON.stringify(${A()}.search(['availability','可用性'], {}).map(h=>h.path))`));
  assert.ok(all.includes('src/main.ts') && !all.some(p => /secret|\.github/.test(p)), all.join(','));
});

step('書き込み：新しいフォルダに1コミットで保存', () => {
  const r = JSON.parse(run(`JSON.stringify(${A()}.writeFiles([{path:'docs/新規/2026/a.md', content:'x'}], 'm'))`));
  assert.strictEqual(repo['design/docs/新規/2026/a.md'], 'x');
  assert.strictEqual(commits, 1);
  assert.ok(r[0].url.endsWith('/blob/main/design/docs/%E6%96%B0%E8%A6%8F/2026/a.md'), r[0].url);
});

step('画像などのバイナリも書ける（Driveのファイルから blob を作成）・既存パスの判定', () => {
  const img = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 255, 128]);
  const f = env.file(env.folder('tmp').getId(), 'logo.png', '');
  Object.values(env.drive.items).find(x => x.name === 'logo.png').data = img;
  const before = commits;
  const r = JSON.parse(run(`JSON.stringify(${A()}.writeFiles([{ path: 'assets/logo.png', copyFrom: '${f.getId()}' }, { path: 'assets/a.md', content: 'x' }], 'm', { state: {} }))`));
  assert.strictEqual(r.length, 2);
  assert.deepStrictEqual(repo['design/assets/logo.png'], img);
  assert.strictEqual(repo['design/assets/a.md'], 'x');
  assert.strictEqual(commits, before + 1, '1コミット');
  const ex = JSON.parse(run(`JSON.stringify(${A()}.existingPaths(['assets/logo.png', 'nothing.md']))`));
  assert.deepStrictEqual(ex, { 'assets/logo.png': true });
  // 時間切れなら null を返し、作った blob を state に残す
  const st = JSON.parse(run(`(function(){ const st = {}; const r = ${A()}.writeFiles([{ path: 'x.png', copyFrom: '${f.getId()}' }], 'm', { state: st, deadline: Date.now() - 1 }); return JSON.stringify({ r, st }); })()`));
  assert.strictEqual(st.r, null);
});

step('テンプレート置き場（GitHub）：一覧・フォルダ・共通ルール', () => {
  const b = JSON.parse(mk('https://github.com/acme/app/tree/main/tpl'));
  run(`Registry.update('${env.pid}', p => { p.templateStore = ${JSON.stringify(b.loc)}; })`);
  const idx = JSON.parse(run(`JSON.stringify(ProjectIndex.refresh(Registry.get('${env.pid}')))`));
  assert.deepStrictEqual(idx.templates.items.map(t => t.label), ['設計 / 基本設計書', '要件定義書']);
  assert.deepStrictEqual(idx.templates.items.find(t => t.name === '基本設計書').headings, ['概要', '画面']);
  assert.deepStrictEqual(idx.templates.folders, ['設計']);
  assert.ok(/敬体/.test(idx.templates.rules));
  assert.deepStrictEqual(idx.sources[JSON.parse(run(`JSON.stringify(Registry.get('${env.pid}').sources[0].id)`))].folders.sort(), ['assets', 'docs', 'docs/api', 'docs/新規', 'docs/新規/2026', 'src']);
});

console.log(failures ? `\n${failures} 件失敗` : '\nすべて成功');
process.exit(failures ? 1 : 0);

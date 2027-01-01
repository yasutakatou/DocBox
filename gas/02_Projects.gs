/**
 * 02_Projects.gs
 * 案件（プロジェクト）と「置き場」（ソース置き場・テンプレート置き場）の管理
 *
 * 置き場は GitHub と Google Drive の2種類。URLを貼るだけで種類を判定する。
 *
 * 案件
 *   { id, name, channels:[チャンネルID], sources:[置き場], templateStore: 置き場|null, outputSourceId,
 *     lastDir:{置き場ID: 前回選んだ保存フォルダ}, createdBy, createdAt, updatedAt,
 *     drive:{rootId, jobsId, outputsId, libraryId} }
 * 置き場
 *   { id, type:'github'|'drive', conf:{…}, label, status:'pending'|'ok'|'error', detail, checkedAt }
 * GitHubのトークンは置き場ごとに別キー（SECRET_<案件ID>_<置き場ID>）。入力が無ければ GITHUB_TOKEN を使う。
 */

const PROJECT_ID_RE = /^p[a-f0-9]{12}$/;

const Registry = {
  key_(id) { return 'PROJECT_' + id; },
  secretKey_(pid, lid) { return 'SECRET_' + pid + '_' + lid; },
  get(id) { return PROJECT_ID_RE.test(String(id)) ? Store.getJson(this.key_(id)) : null; },
  must(id) { const p = this.get(id); if (!p) throw new Error('案件が見つかりません（削除された可能性があります）'); return p; },
  list() {
    return Store.keys().filter(k => k.indexOf('PROJECT_') === 0)
      .map(k => Store.getJson(k)).filter(Boolean)
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  },
  save(project) { project.updatedAt = nowIso_(); Store.setJson(this.key_(project.id), project); return project; },
  /** 読み込み→変更→保存をロック内で行う（ワーカーと画面操作の同時更新対策） */
  update(id, fn) {
    return withLock_(() => { const p = this.must(id); fn(p); return this.save(p); });
  },
  create(data) {
    const p = Object.assign({ id: uid_('p'), sources: [], templateStore: null, channels: [], lastDir: {}, createdAt: nowIso_() }, data);
    return this.save(p);
  },
  remove(id) {
    const p = this.get(id);
    if (p) allLocations_(p).forEach(l => Store.del(this.secretKey_(id, l.id)));
    Store.del(this.key_(id));
  },
  getSecret(pid, lid) { return Store.getJson(this.secretKey_(pid, lid)); },
  setSecret(pid, lid, obj) { if (obj) Store.setJson(this.secretKey_(pid, lid), obj); else Store.del(this.secretKey_(pid, lid)); },
};

function allLocations_(p) { return (p.sources || []).concat(p.templateStore ? [p.templateStore] : []); }
function findLocation_(p, lid) { return allLocations_(p).filter(l => l.id === lid)[0] || null; }

/** 依頼文・チャンネルから案件の候補を絞る */
function resolveProjects_(text, channel) {
  const all = Registry.list();
  if (all.length <= 1) return all;
  const t = String(text || '');
  const named = all.filter(p => p.name && t.indexOf(p.name) >= 0).sort((a, b) => b.name.length - a.name.length);
  if (named.length) return [named[0]];
  const inChannel = all.filter(p => (p.channels || []).indexOf(channel) >= 0);
  return inChannel.length ? inChannel : all;
}

/* ───────── 置き場：URLから種類を判定 ───────── */
const Locations = {
  TYPE_LABEL: { github: 'GitHub', drive: 'Google Drive' },
  HINT_URL: 'GitHubのリポジトリ（またはフォルダ）のURL、またはGoogle DriveのフォルダのURL',
  HINT_AUTH: 'GitHubだけ使います。空欄なら管理者が設定した既定のトークン（GITHUB_TOKEN）を使います。Google Driveは不要です。',

  /** @return {{type:string, conf:Object}} 判定できなければ利用者向けの文言で例外 */
  parse(input) {
    const s = String(input || '').trim().replace(/^<|>$/g, '').split('|')[0]; // Slackの <url|text> 形式も受ける
    if (!s) throw new Error('URLを入力してください。');
    let m;
    if ((m = s.match(/drive\.google\.com\/(?:drive\/(?:u\/\d+\/)?(?:mobile\/)?folders\/|open\?id=)([\w-]{10,})/))) {
      return { type: 'drive', conf: { folderId: m[1] } };
    }
    if ((m = s.match(/^(?:https?:\/\/)?(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:\/(tree|blob)\/([^/?#]+)(\/[^?#]*)?)?\/?(?:[?#].*)?$/))) {
      let base = trimSlashes_(decodeURIComponent(m[5] || ''));
      if (m[3] === 'blob') base = dirname_(base);
      return { type: 'github', conf: { owner: m[1], repo: m[2], branch: m[4] ? decodeURIComponent(m[4]) : '', basePath: base } };
    }
    if ((m = s.match(/^git@github\.com:([\w.-]+)\/([\w.-]+?)(?:\.git)?$/))) {
      return { type: 'github', conf: { owner: m[1], repo: m[2], branch: '', basePath: '' } };
    }
    if (/drive\.google\.com|docs\.google\.com/.test(s)) {
      throw new Error('Google Driveは「フォルダ」のURLを入力してください（https://drive.google.com/drive/folders/…）。');
    }
    throw new Error('GitHub か Google Drive のURLを入力してください。');
  },

  /** 認証情報欄の入力。空なら null（＝既定のトークンを使う） */
  parseAuth(type, raw) {
    const s = String(raw || '').trim();
    if (!s) return null;
    if (type === 'drive') throw new Error('Google Driveは認証情報が不要です。空欄にしてください。');
    return { token: s };
  },

  defaultLabel(type, conf) {
    if (type === 'github') return `${conf.owner}/${conf.repo}${conf.basePath ? '/' + conf.basePath : ''}`;
    return `フォルダ ${conf.folderId.slice(0, 10)}…`;
  },

  /** 新しい置き場を作る（保存はしない）。例外の field は 'url' か 'auth' */
  build(url, auth, label) {
    let parsed, secret;
    try { parsed = this.parse(url); } catch (e) { e.field = 'url'; throw e; }
    try { secret = this.parseAuth(parsed.type, auth); } catch (e) { e.field = 'auth'; throw e; }
    const custom = String(label || '').trim();
    const loc = {
      id: uid_('l', 8), type: parsed.type, conf: parsed.conf,
      label: custom || this.defaultLabel(parsed.type, parsed.conf), customLabel: !!custom,
      status: 'pending', url: String(url).trim(),
    };
    return { loc, secret };
  },

  display(loc) {
    const icon = loc.status === 'ok' ? '✅' : loc.status === 'error' ? '⚠️' : '⏳';
    return `${icon} ${this.TYPE_LABEL[loc.type] || loc.type}：${loc.label}`;
  },
  short(loc) { return `${this.TYPE_LABEL[loc.type] || loc.type}：${loc.label}`; },
};

/**
 * ── 置き場アダプタの共通インターフェース ──
 *   healthCheck()                            → {ok, detail, name?, conf?}   conf は判明した既定ブランチなど
 *   listFolders(maxDepth)                    → ['docs', 'docs/design', …]   置き場のルートからの相対パス
 *   listFiles(prefix, {maxDepth})            → [{path, url, id?, mime?, size?}]
 *   readFile(path)                           → string | null
 *   readEntries(files)                       → (string|null)[]   listFiles の結果をまとめて読む
 *   writeFiles([{path, content}], message)   → [{path, url}]   途中のフォルダは自動で作る
 *   search(keywords, {limit, within})        → [{path, url, text, score}]   within: 検索するフォルダ（空なら全体）
 */
function createAdapter_(project, loc) {
  if (loc.type === 'github') {
    const sec = Registry.getSecret(project.id, loc.id) || {};
    const token = sec.token || Props.get('GITHUB_TOKEN');
    if (!token) throw new Error('GitHubのトークンがありません。登録画面の「認証情報」に入力するか、管理者にスクリプトプロパティ GITHUB_TOKEN の設定を依頼してください。');
    return new GitHubAdapter(loc.conf, { token });
  }
  if (loc.type === 'drive') return new DriveAdapter(loc.conf);
  throw new Error('未対応の置き場です（GitHub と Google Drive のみ）: ' + loc.type);
}

/* ───────── フォルダの指定 ───────── */
/** フォルダ選択肢の短いキー（Slackの選択肢の値は150文字までのため） */
function folderKey_(lid, path) { return md5Hex_(lid + '|' + path, 10); }

/**
 * フォルダの選択肢の値。「置き場ID|パス」にしておくと、モーダルの送信時にジョブを読まずに済む（3秒制限対策）。
 * 150文字を超える長いパスだけは短いキー（k:…）にして、ワーカーでジョブのフォルダ一覧から引く。
 */
function folderVal_(f) { const v = f.l + '|' + f.p; return v.length <= 150 ? v : 'k:' + (f.k || folderKey_(f.l, f.p)); }
function parseFolderVal_(v, folders) {
  v = String(v || '');
  if (!v) return null;
  if (v.indexOf('k:') === 0) { const f = (folders || []).filter(x => x.k === v.slice(2))[0]; return f ? { l: f.l, p: f.p } : null; }
  const i = v.indexOf('|');
  return i < 0 ? null : { l: v.slice(0, i), p: v.slice(i + 1) };
}

/** 新しいフォルダ名の検査。正しければ正規化したパス、空なら ''、不正なら例外 */
function normalizeNewDir_(input) {
  const s = trimSlashes_(String(input || '').trim().replace(/\\/g, '/'));
  if (!s) return '';
  const segs = s.split('/').map(x => x.trim());
  segs.forEach(seg => {
    if (!seg || seg === '.' || seg === '..') throw new Error('フォルダ名に空の階層や「..」は使えません。');
    if (/^\./.test(seg)) throw new Error('「.」で始まるフォルダ名は使えません。');
    if (/[:*?"<>|]/.test(seg)) throw new Error('フォルダ名に : * ? " < > | は使えません。');
    if (seg.length > 60) throw new Error('フォルダ名は1階層60文字までにしてください。');
  });
  return segs.join('/');
}

function normalizeFileName_(input, fallback) {
  let s = String(input || '').trim().replace(/[\\/:*?"<>|]+/g, '_');
  if (!s) s = fallback;
  if (!/\.md$/i.test(s)) s += '.md';
  return s.slice(0, 100);
}

/** パスが検索範囲（{l, p} の配列。空なら全体）に入るか */
function inScope_(scope, lid, path) {
  if (!scope || !scope.length) return true;
  return scope.some(s => s.l === lid && (!s.p || path === s.p || String(path).indexOf(s.p + '/') === 0));
}

/* ───────── 作業用Driveフォルダ（ジョブ・生成物・ライブラリ） ───────── */
function projectFolders_(project) {
  const d = project.drive || {};
  if (d.rootId && d.jobsId && d.outputsId && d.libraryId) return d;
  return Registry.update(project.id, p => {
    p.drive = p.drive || {};
    const root = p.drive.rootId ? DriveApp.getFolderById(p.drive.rootId) : getRootFolder_().createFolder(`${safeFileName_(p.name)}_${p.id}`);
    p.drive.rootId = root.getId();
    ['jobs', 'outputs', 'library'].forEach(sub => {
      if (p.drive[sub + 'Id']) return;
      const it = root.getFoldersByName(sub);
      p.drive[sub + 'Id'] = (it.hasNext() ? it.next() : root.createFolder(sub)).getId();
    });
    project.drive = p.drive;
  }).drive;
}

/**
 * ライブラリ：ソース置き場へ追加した生成物の控え。
 * GitHubのコード検索などは反映まで時間がかかることがあるため、追加した直後から次の生成で確実に参照できるよう控えも検索する。
 */
const Library = {
  add(project, entry, content) {
    const folder = DriveApp.getFolderById(projectFolders_(project).libraryId);
    const f = folder.createFile(safeFileName_(entry.title) + '.md', content, 'text/markdown');
    f.setDescription(JSON.stringify({ title: entry.title, url: entry.url || '', l: entry.l, path: entry.path, where: entry.where || '' }).slice(0, 1500));
    return f.getId();
  },
  /** scope: 検索範囲（空なら全体）、allow: アクセス制限の判定 (lid, path) => 真偽。置き場ごと消された控えは対象外 */
  search(project, kws, limit, scope, allow) {
    if (!project.drive || !project.drive.libraryId) return [];
    const liveLocs = (project.sources || []).map(l => l.id);
    const it = DriveApp.getFolderById(project.drive.libraryId).getFiles();
    const files = [];
    while (it.hasNext() && files.length < 200) {
      const f = it.next();
      let meta = {};
      try { meta = JSON.parse(f.getDescription() || '{}'); } catch (e) { /* noop */ }
      if (liveLocs.indexOf(meta.l) < 0 || !inScope_(scope, meta.l, meta.path || '')) continue;
      if (allow && !allow(meta.l, meta.path || '')) continue;
      files.push({ f, meta });
    }
    const picked = files
      .map(x => Object.assign(x, { s: scoreDoc_(x.f.getName(), '', kws), t: x.f.getLastUpdated().getTime() }))
      .sort((a, b) => (b.s - a.s) || (b.t - a.t))
      .slice(0, 20);
    const docs = picked.map(x => ({
      lid: x.meta.l, rel: x.meta.path || '',
      path: (x.meta.where || 'DocBot生成物') + ' › ' + (x.meta.path || x.f.getName()),
      url: x.meta.url || x.f.getUrl(), text: x.f.getBlob().getDataAsString('UTF-8'),
    }));
    return rankDocs_(docs, kws, limit || 5);
  },
};

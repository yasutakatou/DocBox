/**
 * 10_Adapter_GitHub.gs
 * GitHubリポジトリ（またはその中のフォルダ）を置き場として扱う。
 * 書き込みは Git Data API で1コミットにまとめる。フォルダは書き込み時に自動でできる。
 */

class GitHubAdapter {
  constructor(conf, secret) {
    this.owner = conf.owner;
    this.repo = conf.repo;
    this.branchConf = conf.branch || '';
    this.base = trimSlashes_(conf.basePath);
    this.token = secret.token;
    this.treeCache = null;
  }

  headers_(accept) {
    return { Authorization: 'Bearer ' + this.token, Accept: accept || 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
  }
  api_(path, opt) {
    opt = opt || {};
    return http_('https://api.github.com' + path, Object.assign({}, opt, { headers: Object.assign(this.headers_(opt.accept), opt.headers || {}) }));
  }
  repoPath_() { return `/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}`; }
  full_(p) { return joinPath_(this.base, p); }
  rel_(full) { return this.base && full.indexOf(this.base + '/') === 0 ? full.slice(this.base.length + 1) : full; }
  inBase_(full) { return !this.base || full === this.base || full.indexOf(this.base + '/') === 0; }
  encPath_(full) { return full.split('/').map(encodeURIComponent).join('/'); }

  /** ブランチ未指定ならリポジトリの既定ブランチ（6時間キャッシュ） */
  branch_() {
    if (this.branchConf) return this.branchConf;
    if (this.br_) return this.br_;
    const key = `gh_br_${this.owner}/${this.repo}`.slice(0, 250);
    const cache = CacheService.getScriptCache();
    this.br_ = cache.get(key);
    if (!this.br_) {
      const r = this.api_(this.repoPath_(), { allowError: true });
      if (!r.ok) throw new Error(`リポジトリ ${this.owner}/${this.repo} にアクセスできません (HTTP ${r.code})`);
      this.br_ = r.json().default_branch || 'main';
      cache.put(key, this.br_, 21600);
    }
    return this.br_;
  }

  healthCheck() {
    const r = this.api_(this.repoPath_(), { allowError: true });
    if (r.code === 404) return { ok: false, detail: 'リポジトリが見つかりません。URLとトークンの対象リポジトリを確認してください。' };
    if (r.code === 401) return { ok: false, detail: 'トークンが無効です。' };
    if (!r.ok) return { ok: false, detail: `リポジトリにアクセスできません (HTTP ${r.code})` };
    const j = r.json();
    if (j.permissions && !j.permissions.push) return { ok: false, detail: 'トークンに書き込み権限（Contents: Read and write）がありません。' };
    const branch = this.branchConf || j.default_branch || 'main';
    return { ok: true, detail: `${j.full_name}（${branch}）に接続しました`, name: `${j.full_name}${this.base ? '/' + this.base : ''}`, conf: { branch } };
  }

  webUrl(p) { return `https://github.com/${this.owner}/${this.repo}/blob/${encodeURIComponent(this.branch_())}/${this.encPath_(this.full_(p))}`; }

  tree_() {
    if (this.treeCache) return this.treeCache;
    const r = this.api_(`${this.repoPath_()}/git/trees/${encodeURIComponent(this.branch_())}?recursive=1`, { allowError: true });
    if (r.code === 404 || r.code === 409) return (this.treeCache = []); // 空リポジトリ
    if (!r.ok) throw new Error('GitHub tree: HTTP ' + r.code);
    return (this.treeCache = (r.json().tree || []).filter(t => this.inBase_(t.path)));
  }

  listFolders(maxDepth) {
    return this.tree_()
      .filter(t => t.type === 'tree' && t.path !== this.base)
      .map(t => this.rel_(t.path))
      .filter(p => p.split('/').length <= (maxDepth || 3) && !p.split('/').some(seg => /^\./.test(seg)));
  }

  listFiles(prefix, opts) {
    const root = trimSlashes_(prefix);
    const maxDepth = (opts && opts.maxDepth) || 99;
    return this.tree_()
      .filter(t => t.type === 'blob')
      .map(t => ({ path: this.rel_(t.path), size: t.size }))
      .filter(f => (!root || f.path.indexOf(root + '/') === 0) && f.path.split('/').length - (root ? root.split('/').length : 0) <= maxDepth)
      .map(f => Object.assign(f, { url: this.webUrl(f.path) }));
  }

  contentsReq_(p) {
    return {
      url: `https://api.github.com${this.repoPath_()}/contents/${this.encPath_(this.full_(p))}?ref=${encodeURIComponent(this.branch_())}`,
      headers: this.headers_('application/vnd.github.raw+json'),
    };
  }

  readFile(p) {
    const req = this.contentsReq_(p);
    const r = http_(req.url, { headers: req.headers, allowError: true });
    if (r.code === 404) return null;
    if (!r.ok) throw new Error(`GitHub read ${p}: HTTP ${r.code}`);
    return r.text;
  }

  readMany(paths) { return httpAll_(paths.map(p => this.contentsReq_(p))).map(r => (r.ok ? r.text : null)); }
  readEntries(files) { return this.readMany(files.map(f => f.path)); }

  /** within: 検索するフォルダ（相対パス）。空なら全体 */
  search(keywords, opts) {
    opts = opts || {};
    const kws = normKeywords_(keywords);
    const within = opts.within || [];
    const allow = opts.allow || (() => true); // アクセス制限（(相対パス) => 真偽）
    const inScope = p => (!within.length || within.some(w => p === w || p.indexOf(w + '/') === 0)) && allow(p);
    const files = this.tree_()
      .filter(t => t.type === 'blob')
      .map(t => ({ path: this.rel_(t.path), size: t.size }))
      .filter(f => isTextPath_(f.path) && f.size < 300000 && inScope(f.path) && !f.path.split('/').some(seg => /^\./.test(seg)));

    // 候補：GitHubのコード検索の結果 + パス名が一致するもの（小さいリポジトリなら全件）
    const cand = {};
    try {
      kws.slice(0, 2).forEach(k => {
        const scopeQ = within.length === 1 ? ` path:${this.full_(within[0])}` : (this.base ? ` path:${this.base}` : '');
        const q = `${k} repo:${this.owner}/${this.repo}${scopeQ}`;
        const r = this.api_('/search/code?per_page=20&q=' + encodeURIComponent(q), { allowError: true, retry: 0 });
        if (r.ok) (r.json().items || []).forEach(it => { cand[this.rel_(it.path)] = true; });
      });
    } catch (e) { console.warn('code search skipped', e); }
    files
      .map(f => ({ path: f.path, s: scoreDoc_(f.path, '', kws) }))
      .sort((a, b) => b.s - a.s)
      .slice(0, files.length <= 60 ? 60 : 40)
      .forEach(f => { cand[f.path] = true; });

    const valid = {};
    files.forEach(f => { valid[f.path] = true; });
    const paths = Object.keys(cand).filter(p => valid[p]).slice(0, 60);
    const texts = this.readMany(paths);
    return rankDocs_(paths.map((p, i) => ({ path: p, url: this.webUrl(p), text: texts[i] })), kws, opts.limit);
  }

  webTreeUrl_(p) { return `https://github.com/${this.owner}/${this.repo}/tree/${encodeURIComponent(this.branch_())}/${this.encPath_(this.full_(p))}`; }
  folderUrl(p) { return this.webTreeUrl_(p).replace(/\/$/, ''); }

  /** 既にあるパス { path: true } */
  existingPaths(paths) {
    const have = {};
    this.tree_().filter(t => t.type === 'blob').forEach(t => { have[this.rel_(t.path)] = true; });
    const out = {};
    paths.forEach(p => { if (have[p]) out[p] = true; });
    return out;
  }

  /**
   * 複数ファイルを1コミットにまとめて書き込む（途中のフォルダは自動でできる）
   * files: [{path, content}]（テキスト）か [{path, blob}] / [{path, copyFrom: DriveファイルID}]（画像・Officeなども可）
   * opts.state / opts.deadline を渡すと、時間切れのとき null を返し、作成済みのデータを state に残して次回続きから進める
   */
  writeFiles(files, message, opts) {
    opts = opts || {};
    const state = opts.state || {};
    state.shas = state.shas || {};
    if (!files.length) return [];
    const branch = this.branch_();
    const refRes = this.api_(`${this.repoPath_()}/git/ref/heads/${encodeURIComponent(branch)}`, { allowError: true });
    if (refRes.code === 404 || refRes.code === 409) {
      // 空のリポジトリ：最初の1ファイルを Contents API で書いて初回コミットを作る
      const first = this.initCommit_(files[0], message);
      this.treeCache = null;
      const rest = files.length > 1 ? this.writeFiles(files.slice(1), message, opts) : [];
      return rest === null ? null : [first].concat(rest);
    }
    if (!refRes.ok) throw new Error('GitHub ref: HTTP ' + refRes.code + ' ' + refRes.text.slice(0, 200));

    // テキスト以外は先に blob を作る（10件ずつ並列）
    const need = files.filter(f => f.content === undefined && !state.shas[f.path]);
    for (const batch of chunk_(need, 10)) {
      if (opts.deadline && Date.now() > opts.deadline) return null;
      const res = httpAll_(batch.map(f => ({
        url: `https://api.github.com${this.repoPath_()}/git/blobs`, method: 'post', headers: this.headers_(),
        json: { content: Utilities.base64Encode(this.blobOf_(f).getBytes()), encoding: 'base64' },
      })));
      res.forEach((r, i) => {
        if (!r.ok) throw new Error(`GitHub blob ${batch[i].path}: HTTP ${r.code} ${r.text.slice(0, 200)}`);
        state.shas[batch[i].path] = r.json().sha;
      });
    }

    const headSha = refRes.json().object.sha;
    const baseTree = this.api_(`${this.repoPath_()}/git/commits/${headSha}`).json().tree.sha;
    const tree = this.api_(`${this.repoPath_()}/git/trees`, {
      method: 'post',
      json: {
        base_tree: baseTree,
        tree: files.map(f => Object.assign({ path: this.full_(f.path), mode: '100644', type: 'blob' },
          f.content !== undefined ? { content: f.content } : { sha: state.shas[f.path] })),
      },
    }).json();
    const commit = this.api_(`${this.repoPath_()}/git/commits`, { method: 'post', json: { message, tree: tree.sha, parents: [headSha] } }).json();
    this.api_(`${this.repoPath_()}/git/refs/heads/${encodeURIComponent(branch)}`, { method: 'patch', json: { sha: commit.sha } });
    this.treeCache = null;
    return files.map(f => ({ path: f.path, url: this.webUrl(f.path) }));
  }

  blobOf_(f) { return f.blob || DriveApp.getFileById(f.copyFrom).getBlob(); }

  initCommit_(f, message) {
    const b64 = f.content !== undefined ? Utilities.base64Encode(f.content, Utilities.Charset.UTF_8) : Utilities.base64Encode(this.blobOf_(f).getBytes());
    this.api_(`${this.repoPath_()}/contents/${this.encPath_(this.full_(f.path))}`, { method: 'put', json: { message, content: b64 } });
    return { path: f.path, url: this.webUrl(f.path) };
  }
}

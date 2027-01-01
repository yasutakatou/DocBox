/**
 * 13_Zip.gs
 * ZIPを受け取り、Geminiで種別を判定して、フォルダ構成に沿ってソース置き場へ振り分ける
 *
 *  zip_extract（Slackから取得→展開して一時保存）→ zip_classify（Geminiで判定→振り分け案をSlackへ）
 *  → await_zip（配置先・同名ファイルの扱い・要確認ファイルの振り分け先を選んで承認）→ zip_place（配置・CHANGELOG追記）→ done
 *
 * フォルダ構成はコードに書かず、テンプレート置き場の `_folders.md` で変えられる（無ければ DEFAULT_FOLDER_TREE）。
 * `_folders.md` には ``` で囲んだツリーと、自由記述の「振り分けのルール」を書ける。ルールはそのままGeminiに渡す。
 */

// 既定のフォルダ構成 DEFAULT_FOLDER_TREE は 00_Config.gs にある（サンプルテンプレートからも使うため）

/** GitHubには書き込まないフォルダ（Git管理外推奨） */
const GIT_EXCLUDED_DIRS = ['07_tmp'];

/* ───────── フォルダ構成（ツリー表記）の読み込み ───────── */
/**
 * `├── 01_docs/  # 説明` のようなツリー表記を読む。字下げの幅は問わない。
 * @return {{folders:Array<{path,desc}>, rootFiles:Array<{name,desc}>, notes:string}}
 */
function parseFolderTree_(text) {
  const src = String(text || '');
  const fence = src.match(/```[^\n]*\n([\s\S]*?)```/);
  const treeText = fence ? fence[1] : src;
  // 「## 振り分けのルール」の本文をGeminiへの追加ルールにする（HTMLコメントは除く）
  const rest = (fence ? src.replace(fence[0], '') : '').replace(/<!--[\s\S]*?-->/g, '');
  const sec = rest.match(/^##\s*振り分けのルール\s*\n([\s\S]*?)(?=^##\s|(?![\s\S]))/m);
  const notes = (sec ? sec[1] : '').trim();
  const lines = treeText.split('\n').map(l => l.replace(/\r$/, '')).filter(l => l.trim() && !/^[\s│|]*$/.test(l));
  const parsed = lines.map(line => {
    const m = line.match(/^([\s│├└─|`+\\-]*)(.*)$/);
    let body = m[2];
    let desc = '';
    const c = body.match(/\s+#\s?(.*)$/);
    if (c) { desc = c[1].trim(); body = body.slice(0, c.index); }
    return { indent: m[1].length, name: body.trim(), desc };
  }).filter(x => x.name);

  const folders = [], rootFiles = [];
  let stack = [{ indent: -1, path: '' }];
  // 先頭が「project-root/」のような包みのフォルダなら、それをルートとして扱う
  if (parsed.length > 1 && parsed[0].indent === 0 && /\/$/.test(parsed[0].name) && parsed.slice(1).every(x => x.indent > 0)) {
    stack = [{ indent: 0, path: '' }];
    parsed.shift();
  }
  parsed.forEach(x => {
    while (stack.length > 1 && stack[stack.length - 1].indent >= x.indent) stack.pop();
    const parent = stack[stack.length - 1].path;
    if (/\/$/.test(x.name)) {
      const path = joinPath_(parent, x.name.replace(/\/+$/, ''));
      folders.push({ path, desc: x.desc });
      stack.push({ indent: x.indent, path });
    } else if (!parent) {
      rootFiles.push({ name: x.name, desc: x.desc });
    }
  });
  return { folders, rootFiles, notes };
}

/* ───────── ZIPの読み込み（日本語ファイル名対応） ───────── */
/*
 * GAS標準の Utilities.unzip は、Windowsで作ったZIP（ファイル名がShift_JIS）で文字化けや失敗を起こすことがある。
 * そのため中央ディレクトリを自前で読み、ファイル名の文字コードを判定する。
 * 圧縮データ（deflate）は gzip の形に包み直して Utilities.ungzip で展開する。
 */
function u8_(b) { return b & 0xff; }
function le16_(bytes, o) { return u8_(bytes[o]) | (u8_(bytes[o + 1]) << 8); }
function le32_(bytes, o) { return (u8_(bytes[o]) | (u8_(bytes[o + 1]) << 8) | (u8_(bytes[o + 2]) << 16) | (u8_(bytes[o + 3]) << 24)) >>> 0; }
function toSigned_(n) { n &= 0xff; return n > 127 ? n - 256 : n; }

function isValidUtf8_(bytes) {
  for (let i = 0; i < bytes.length;) {
    const b = u8_(bytes[i]);
    const n = b < 0x80 ? 0 : (b >> 5) === 6 ? 1 : (b >> 4) === 14 ? 2 : (b >> 3) === 30 ? 3 : -1;
    if (n < 0) return false;
    for (let k = 1; k <= n; k++) if (i + k >= bytes.length || (u8_(bytes[i + k]) >> 6) !== 2) return false;
    i += n + 1;
  }
  return true;
}

function decodeZipName_(bytes, utf8Flag) {
  const blob = Utilities.newBlob(bytes);
  if (utf8Flag || isValidUtf8_(bytes)) return blob.getDataAsString('UTF-8');
  return blob.getDataAsString('Shift_JIS');
}

/** 中央ディレクトリの一覧 */
function zipEntries_(bytes) {
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
    if (le32_(bytes, i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('ZIPファイルとして読めませんでした（壊れているか、ZIP以外の形式です）。');
  const count = le16_(bytes, eocd + 10);
  let p = le32_(bytes, eocd + 16);
  if (count === 0xffff || p === 0xffffffff) throw new Error('ZIP64形式（4GB超・6万ファイル超）には対応していません。');
  const out = [];
  for (let n = 0; n < count; n++) {
    if (le32_(bytes, p) !== 0x02014b50) throw new Error('ZIPの目次が壊れています。');
    const flags = le16_(bytes, p + 8);
    const nameLen = le16_(bytes, p + 28), extraLen = le16_(bytes, p + 30), commentLen = le16_(bytes, p + 32);
    const name = decodeZipName_(bytes.slice(p + 46, p + 46 + nameLen), (flags & 0x800) !== 0).replace(/\\/g, '/');
    out.push({
      name, flags, method: le16_(bytes, p + 10), crc: le32_(bytes, p + 16),
      compSize: le32_(bytes, p + 20), size: le32_(bytes, p + 24), offset: le32_(bytes, p + 42),
      isDir: /\/$/.test(name), encrypted: (flags & 1) !== 0,
    });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

/** 1ファイル分を展開して Blob にする */
function zipExtract_(bytes, e) {
  if (e.encrypted) throw new Error(`パスワード付きのZIPには対応していません（${e.name}）。`);
  const o = e.offset;
  if (le32_(bytes, o) !== 0x04034b50) throw new Error('ZIPのデータが壊れています：' + e.name);
  const start = o + 30 + le16_(bytes, o + 26) + le16_(bytes, o + 28);
  const data = bytes.slice(start, start + e.compSize);
  if (e.method === 0) return Utilities.newBlob(data);
  if (e.method !== 8) throw new Error(`対応していない圧縮方式です（${e.name}）。`);
  // deflate のデータを gzip（ヘッダー＋データ＋CRC32＋サイズ）に包み直す
  const head = [0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 0xff].map(toSigned_);
  const tail = [e.crc, e.size].reduce((a, v) => a.concat([v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff].map(toSigned_)), []);
  const gz = head.concat(data, tail);
  return Utilities.ungzip(Utilities.newBlob(gz, 'application/x-gzip'));
}

/** 取り込まないファイル（OSが作る管理ファイルなど） */
function isJunkZipPath_(p) {
  return /(^|\/)(__MACOSX|\.git|\.svn|node_modules)(\/|$)/.test(p) || /(^|\/)(\.DS_Store|Thumbs\.db|desktop\.ini)$/i.test(p) || /(^|\/)\._/.test(p);
}

function guessMime_(path) {
  const ext = extOf_(path);
  const map = {
    md: 'text/markdown', txt: 'text/plain', csv: 'text/csv', json: 'application/json', html: 'text/html', xml: 'text/xml',
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', svg: 'image/svg+xml', pdf: 'application/pdf',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  };
  return map[ext] || (isTextPath_(path) ? 'text/plain' : 'application/octet-stream');
}

/** テキストの冒頭（Shift_JIS のファイルも読む） */
function textHead_(blob, n) {
  let s = blob.getDataAsString('UTF-8');
  if (s.indexOf('\uFFFD') >= 0) { try { s = blob.getDataAsString('Shift_JIS'); } catch (e) { /* noop */ } }
  return s.replace(/\u0000/g, '').slice(0, n);
}

/* ───────── Geminiによる振り分け ───────── */
const ZipSort = {
  /** 案件のフォルダ構成（テンプレート置き場の _folders.md、無ければ既定） */
  tree(project) {
    let text = '';
    if (project.templateStore) {
      const idx = ProjectIndex.cached(project) || ProjectIndex.refresh(project);
      text = (idx.templates && idx.templates.folderTree) || '';
    }
    const t = parseFolderTree_(text || DEFAULT_FOLDER_TREE);
    if (!t.folders.length) return Object.assign(parseFolderTree_(DEFAULT_FOLDER_TREE), { source: '既定（_folders.md を読めませんでした）' });
    return Object.assign(t, { source: text ? 'テンプレート置き場の _folders.md' : '既定' });
  },

  system(tree) {
    const lines = tree.folders.map(f => `- ${f.path}${f.desc ? '：' + f.desc : ''}`)
      .concat(tree.rootFiles.length ? [`- （ルート）：${tree.rootFiles.map(r => r.name + (r.desc ? '（' + r.desc + '）' : '')).join('、')}`] : []);
    return `あなたはプロジェクト資料の整理担当です。ZIPに入っていたファイルを、次のフォルダ構成のどこに置くべきか判定し、JSONだけを返してください。

# フォルダ構成
${lines.join('\n')}
${tree.notes ? '\n# この案件の振り分けのルール\n' + tree.notes + '\n' : ''}
# 判定のルール
- 振り分け先（to）は、上のフォルダのパスのどれかをそのまま書く。ルートに置く場合は "" にする。
- ソースコード・テスト・設定のようにフォルダでまとまっているものは、フォルダ単位で判定する。
  from をフォルダのパス（末尾に /）にすると、中の階層を保ったまま to の下へ移す。
  package.json・pom.xml・build.gradle・go.mod・requirements.txt などがあるフォルダは分割しない。
- ファイル単位で判定したものは、to の直下に置く。
- すでにこのフォルダ構成に沿っているパスは、同じ場所にする。
- ファイル名・フォルダ名・冒頭の内容から判断する。どちらとも取れるものは unsure に入れ、候補のフォルダを suggest に書く。
- すべてのファイルが、moves か unsure のどちらかに含まれるようにする。

{"moves":[{"from":"ZIP内のパス（フォルダなら末尾に /）","to":"振り分け先フォルダ","reason":"短い理由"}],
 "unsure":[{"from":"ZIP内のパス","suggest":"候補のフォルダ","reason":"迷った理由"}]}`;
  },

  input(job) {
    const es = job.zip.entries;
    const list = es.map(e => `- ${e.path}（${Math.max(1, Math.round(e.size / 1024))}KB）`).join('\n');
    let budget = 40000;
    const heads = [];
    es.filter(e => e.head).forEach(e => {
      if (budget <= 0) return;
      const h = e.head.slice(0, Math.min(e.head.length, budget));
      budget -= h.length;
      heads.push(`## ${e.path}\n\`\`\`\n${h}\n\`\`\``);
    });
    return `# ZIPファイル名\n${job.zipFile.name}\n\n# 依頼文\n${job.request || '（なし）'}\n\n# ファイル一覧（${es.length}件）\n${list}\n\n# テキストファイルの冒頭\n${heads.join('\n\n') || '（なし）'}`;
  },

  /** Geminiの結果をファイルごとの振り分け先にする。フォルダ構成にない振り分け先は「要確認」に回す */
  plan(entries, res, tree) {
    const allowed = {};
    tree.folders.forEach(f => { allowed[f.path] = true; });
    const validTo = to => {
      const t = trimSlashes_(String(to === undefined || to === null ? '' : to));
      if (!t) return { ok: true, to: '' };
      if (allowed[t]) return { ok: true, to: t };
      // フォルダ構成の下に新しい階層を作る指定は認める（例：02_src/frontend/web）
      const base = Object.keys(allowed).filter(a => t.indexOf(a + '/') === 0).sort((a, b) => b.length - a.length)[0];
      return base ? { ok: true, to: t } : { ok: false, to: t };
    };
    const norm = x => ({ from: String(x.from || '').replace(/^\/+/, ''), to: x.to, suggest: x.suggest, reason: String(x.reason || '').slice(0, 120) });
    const moves = (res.moves || []).map(norm).filter(m => m.from).sort((a, b) => b.from.length - a.from.length);
    const unsure = (res.unsure || []).map(norm).filter(u => u.from);
    const matches = (from, path) => from === path || (/\/$/.test(from) ? path.indexOf(from) === 0 : path.indexOf(from + '/') === 0);

    return entries.map(e => {
      const u = unsure.filter(x => x.from === e.path)[0];
      const m = u ? null : moves.filter(x => matches(x.from, e.path))[0];
      if (m) {
        const v = validTo(m.to);
        if (v.ok) {
          const isDir = /\/$/.test(m.from) || m.from !== e.path;
          const rest = isDir ? e.path.slice(m.from.replace(/\/?$/, '/').length) : basename_(e.path);
          return { i: e.i, path: e.path, dest: joinPath_(v.to, rest), reason: m.reason };
        }
        return { i: e.i, path: e.path, dest: null, suggest: '', reason: `フォルダ構成にない振り分け先（${v.to}）` };
      }
      const uu = u || unsure.filter(x => matches(x.from, e.path))[0];
      if (uu) {
        const v = validTo(uu.suggest);
        return { i: e.i, path: e.path, dest: null, suggest: v.ok && uu.suggest ? v.to : '', reason: uu.reason || '判断がつきませんでした' };
      }
      return { i: e.i, path: e.path, dest: null, suggest: '', reason: 'Geminiが振り分けませんでした' };
    });
  },

  /** 振り分け先フォルダ（ツリーのどのフォルダに入るか）ごとの件数 */
  summary(items, tree) {
    const folders = tree.folders.map(f => f.path).sort((a, b) => b.length - a.length);
    const groups = {};
    items.filter(x => x.dest !== null).forEach(x => {
      const dir = dirname_(x.dest);
      const key = folders.filter(f => dir === f || dir.indexOf(f + '/') === 0)[0] || (dir || '（ルート）');
      (groups[key] = groups[key] || []).push(x);
    });
    return Object.keys(groups).sort().map(k => ({ folder: k, items: groups[k] }));
  },
};

/* ───────── 受付 ───────── */
function startZip_(req, file) {
  const maxMb = Number(Props.get('ZIP_MAX_MB', APP.ZIP_MAX_MB));
  if (file.size && file.size > maxMb * 1024 * 1024) {
    return postTo_(req, { text: `⚠️ ZIPが大きすぎます（${Math.round(file.size / 1024 / 1024)}MB）。${maxMb}MB以下に分けて送ってください。` });
  }
  const r = Object.assign({}, req, { zip: { id: file.id, name: file.name || 'upload.zip', size: file.size || 0 } });
  if (!Registry.list().length) return postTo_(r, SlackUI.noProject(isAdmin_(r.user)));
  const cands = resolveProjects_(r.text, r.channel);
  if (cands.length === 1) return beginZipJob_(cands[0], r, null);
  const key = uid_('r');
  CacheService.getScriptCache().put('req_' + key, JSON.stringify(r), 21600);
  return postTo_(r, SlackUI.projectPick(cands, key));
}

function beginZipJob_(project, req, replaceTs) {
  const base = {
    kind: 'zip', request: req.text || '', user: req.user, channel: req.channel,
    threadTs: req.threadTs || null, flat: !!req.isDm && !req.threadTs, log: [],
    zipFile: req.zip, plan: { document_title: `ZIPの振り分け：${req.zip.name}` }, step: 'zip_extract',
  };
  const msg = SlackUI.progress(base, '📦 ZIPを受け取りました。展開しています…');
  const posted = replaceTs ? (Slack.update(req.channel, replaceTs, msg), { ts: replaceTs }) : postTo_(req, msg);
  base.statusTs = posted.ts;
  if (!base.threadTs && !base.flat) base.threadTs = posted.ts;
  const job = Jobs.create(project, base);
  Queue.enqueue({ p: project.id, j: job.id });
  return job;
}

/* ───────── パイプラインのステップ（Pipeline.step から呼ばれる。this は Pipeline） ───────── */
const ZipSteps = {
  /* ① SlackからZIPを取得 → 展開して一時フォルダへ（時間切れなら続きから） */
  s_zip_extract(project, job) {
    const deadline = Date.now() + APP.STEP_BUDGET_MS;
    const jobsFolder = DriveApp.getFolderById(projectFolders_(project).jobsId);

    if (!job.zip) {
      const dl = Slack.downloadFile(job.zipFile.id);
      const maxMb = Number(Props.get('ZIP_MAX_MB', APP.ZIP_MAX_MB));
      const raw = dl.blob.getBytes();
      if (raw.length > maxMb * 1024 * 1024) throw new Error(`ZIPが大きすぎます（${maxMb}MBまで）`);
      if (u8_(raw[0]) !== 0x50 || u8_(raw[1]) !== 0x4b) throw new Error('ZIPファイルを取得できませんでした（Slackアプリに files:read の権限があるか確認してください）');
      const temp = jobsFolder.createFolder('zip_' + job.id);
      const rawFile = temp.createFile(Utilities.newBlob(raw, 'application/zip', 'source.zip'));

      const all = zipEntries_(raw);
      const files = all.map((e, ci) => ({ ci, name: e.name, size: e.size, isDir: e.isDir })).filter(e => !e.isDir && !isJunkZipPath_(e.name));
      const maxFiles = Number(Props.get('ZIP_MAX_FILES', APP.ZIP_MAX_FILES));
      if (!files.length) throw new Error('ZIPの中にファイルがありません');
      if (files.length > maxFiles) throw new Error(`ファイルが多すぎます（${files.length}件。${maxFiles}件まで）。ZIPを分けて送ってください`);
      const total = files.reduce((a, e) => a + e.size, 0);
      if (total > APP.ZIP_MAX_TOTAL_MB * 1024 * 1024) throw new Error(`展開後の合計が大きすぎます（${APP.ZIP_MAX_TOTAL_MB}MBまで）`);

      // 全体が1つのフォルダに包まれているZIP（「資料一式/…」）は、その包みを外す
      const firsts = {};
      files.forEach(e => { firsts[e.name.split('/')[0]] = true; });
      const keys = Object.keys(firsts);
      const root = keys.length === 1 && files.every(e => e.name.indexOf('/') > 0) ? keys[0] + '/' : '';

      job.zip = {
        tempId: temp.getId(), rawId: rawFile.getId(), root, cursor: 0,
        entries: files.map((e, i) => ({ i, ci: e.ci, path: e.name.slice(root.length), size: e.size })),
      };
      this.status_(job, `📦 ${files.length}件のファイルを展開しています…`);
    }

    const raw = DriveApp.getFileById(job.zip.rawId).getBlob().getBytes();
    const central = zipEntries_(raw);
    const temp = DriveApp.getFolderById(job.zip.tempId);
    for (; job.zip.cursor < job.zip.entries.length; job.zip.cursor++) {
      if (Date.now() > deadline) return true; // 続きは次の実行で
      const e = job.zip.entries[job.zip.cursor];
      const blob = zipExtract_(raw, central[e.ci]).setName(`${e.i}_${basename_(e.path)}`).setContentType(guessMime_(e.path));
      e.fileId = temp.createFile(blob).getId();
      e.text = isTextPath_(e.path);
      if (e.text && e.size < 300000) e.head = textHead_(blob, /\.(md|txt|rst|adoc|csv)$/i.test(e.path) ? 400 : 150);
    }
    this.status_(job, '🤖 Geminiが振り分け先を判定しています…', `✅ ZIPを展開：${job.zip.entries.length}件${job.zip.root ? `（包みのフォルダ「${job.zip.root}」を外しました）` : ''}`);
    job.step = 'zip_classify';
    return true;
  },

  /* ② Geminiで振り分け先を判定し、振り分け案をSlackへ */
  s_zip_classify(project, job) {
    const tree = ZipSort.tree(project);
    const res = LLM.json({ maxTokens: 8000, system: ZipSort.system(tree), messages: [{ role: 'user', content: ZipSort.input(job) }] });
    job.zip.items = ZipSort.plan(job.zip.entries, res, tree);
    job.zip.tree = { folders: tree.folders, rootFiles: tree.rootFiles, source: tree.source };

    const lines = job.zip.items.map(x => `| ${x.path} | ${x.dest === null ? '要確認' + (x.suggest ? '（候補：' + x.suggest + '）' : '') : x.dest || '（ルート）'} | ${x.reason || ''} |`);
    const listMd = `# 振り分け案：${job.zipFile.name}\n\nフォルダ構成：${tree.source}\n\n| ZIP内のパス | 振り分け先 | 理由 |\n| --- | --- | --- |\n${lines.join('\n')}\n`;
    try { Slack.uploadText(job.channel, job.threadTs, '振り分け案.md', '振り分け案', listMd, '📎 全ファイルの振り分け案です。'); } catch (e) { console.warn(e); }

    if ((project.sources || []).length) {
      const idx = ProjectIndex.refresh(project);
      job.folders = ProjectIndex.folderList(project, idx, 'sources');
    }
    const ui = SlackUI.zipPlan(project, job);
    job.zipPlanBlocks = ui.blocks;
    job.zipPlanTs = Slack.post(job.channel, job.threadTs, ui).ts;
    const unsure = job.zip.items.filter(x => x.dest === null).length;
    this.status_(job, '💬 振り分け案を作りました。下のメッセージで配置先を選んでください。', `✅ Geminiが判定：${job.zip.items.length - unsure}件を振り分け、要確認 ${unsure}件`);
    job.step = (project.sources || []).length ? 'await_zip' : 'done';
    if (job.step === 'done') zipCleanup_(job);
    return false;
  },

  /* ③ 承認された配置先へ書き込み、CHANGELOG.md に記録 */
  s_zip_place(project, job) {
    const deadline = Date.now() + APP.STEP_BUDGET_MS;
    const z = job.zip;
    const loc = findLocation_(project, z.target.l);
    if (!loc) throw new Error('配置先の置き場が見つかりません（削除された可能性があります）');
    const ad = createAdapter_(project, loc);

    if (!z.final) {
      const rules = Acl.rules(project.id);
      const stamp = fmtDate_(new Date(), 'yyyyMMdd-HHmm');
      const want = z.items.filter(x => x.dest !== null).map(x => ({ i: x.i, path: joinPath_(z.target.base, x.dest), rel: x.dest }));
      const existing = ad.existingPaths(want.map(w => w.path));
      z.final = [];
      z.skipped = [];
      want.forEach(w => {
        const e = z.entries[w.i];
        if (loc.type === 'github' && GIT_EXCLUDED_DIRS.some(d => w.rel === d || w.rel.indexOf(d + '/') === 0)) return z.skipped.push({ path: w.rel, reason: 'Git管理外のフォルダ' });
        if (!Acl.canWrite(rules, job.zipApprovedBy, loc.id, w.path)) return z.skipped.push({ path: w.rel, reason: '保存が制限されたフォルダ' });
        let path = w.path;
        if (existing[path]) {
          if (z.policy === 'skip') return z.skipped.push({ path: w.rel, reason: '同じ名前のファイルがある' });
          if (z.policy === 'rename') { const ext = extOf_(path); path = ext ? `${path.slice(0, -(ext.length + 1))}_${stamp}.${ext}` : `${path}_${stamp}`; }
        }
        z.final.push({ path, rel: w.rel, fileId: e.fileId });
      });
      z.unplaced = z.items.filter(x => x.dest === null).length;
      z.writeState = {};
      this.status_(job, `📁 ${z.final.length}件を配置しています…`);
    }

    if (z.final.length) {
      const res = ad.writeFiles(z.final.map(f => ({ path: f.path, copyFrom: f.fileId })),
        `[docbot] ZIP取り込み: ${job.zipFile.name}（承認: ${job.zipApprovedBy}）`, { state: z.writeState, deadline });
      if (res === null) return true; // 時間切れ。続きは次の実行で
    }

    // CHANGELOG.md に追記（無ければ作る）。README.md が無ければフォルダ説明で作る
    const extra = [];
    const clPath = joinPath_(z.target.base, 'CHANGELOG.md');
    const counts = ZipSort.summary(z.final.map(f => ({ dest: f.rel })), { folders: z.tree.folders }).map(g => `- ${g.folder}：${g.items.length}件`);
    const entry = [`## ${fmtDate_(new Date())} ZIP取り込み「${job.zipFile.name}」`, '', `- 依頼：Slack ${job.user}　承認：Slack ${job.zipApprovedBy}`, ...counts,
      ...(z.skipped.length ? [`- 配置しなかったファイル：${z.skipped.length}件（${z.skipped.slice(0, 5).map(s => s.path + '：' + s.reason).join('、')}${z.skipped.length > 5 ? ' ほか' : ''}）`] : []),
      ...(z.unplaced ? [`- 要確認のまま配置しなかったファイル：${z.unplaced}件`] : []), ''].join('\n');
    const cur = ad.readFile(clPath);
    const next = cur ? (/^# .*\n/.test(cur) ? cur.replace(/^(# .*\n\n?)/, `$1${entry}\n`) : `${entry}\n${cur}`) : `# 変更履歴\n\n${entry}`;
    extra.push({ path: clPath, content: next });
    const rdPath = joinPath_(z.target.base, 'README.md');
    if (!z.final.some(f => f.path === rdPath) && ad.readFile(rdPath) === null) {
      extra.push({ path: rdPath, content: `# ${project.name}\n\n## フォルダ構成\n\n| フォルダ | 内容 |\n| --- | --- |\n` + z.tree.folders.map(f => `| \`${f.path}/\` | ${f.desc || ''} |`).join('\n') + '\n' });
    }
    ad.writeFiles(extra, `[docbot] CHANGELOG 更新: ${job.zipFile.name}`);

    ProjectIndex.invalidate(project.id);
    Audit.log('ZIPの配置', project, job.zipApprovedBy, `${Locations.short(loc)} › ${z.target.base || '（ルート）'}`, '成功', `${job.zipFile.name}：${z.final.length}件、スキップ ${z.skipped.length}件、要確認 ${z.unplaced}件`);
    const url = ad.folderUrl ? ad.folderUrl(z.target.base) : '';
    const where = `${Locations.short(loc)} › ${z.target.base || '（ルート）'}`;
    const line = `✅ <@${job.zipApprovedBy}> さんの承認で、${url ? `<${url}|${esc_(where)}>` : '`' + esc_(where) + '`'} に *${z.final.length}件* を配置しました。` +
      (z.skipped.length ? `（配置しなかったファイル ${z.skipped.length}件）` : '') + '\nCHANGELOG.md に記録しました。次回から検索対象になります。';
    try { Slack.update(job.channel, job.zipPlanTs, SlackUI.resolved(job.zipPlanBlocks, line)); } catch (e) { console.warn(e); }
    this.status_(job, '✅ 配置しました。', `✅ ${z.final.length}件を配置`);
    zipCleanup_(job);
    job.step = 'done';
    return false;
  },

};

/** 一時フォルダを片付ける */
function zipCleanup_(job) {
  try { if (job.zip && job.zip.tempId) DriveApp.getFolderById(job.zip.tempId).setTrashed(true); } catch (e) { console.warn('zip cleanup', e.message); }
}

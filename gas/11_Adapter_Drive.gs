/**
 * 11_Adapter_Drive.gs
 * Google Drive のフォルダを置き場として扱う。認証情報は不要（このGASをデプロイしたアカウントの権限で動く）。
 * 共有ドライブのフォルダも使える。Googleドキュメントは Markdown に変換して読む。
 * 書き込みは Markdown（.md）ファイル。同じ名前のファイルがあれば中身を上書きする。
 */

const GDOC_MIME = 'application/vnd.google-apps.document';
const GFOLDER_MIME = 'application/vnd.google-apps.folder';

class DriveAdapter {
  constructor(conf) {
    this.rootId = conf.folderId;
    this.walked = null;
  }

  root_() { return DriveApp.getFolderById(this.rootId); }

  healthCheck() {
    let f;
    try { f = this.root_(); f.getName(); } catch (e) {
      return { ok: false, detail: `フォルダを開けません。${Session.getEffectiveUser().getEmail() || 'GASを動かしているアカウント'} に、このフォルダの編集権限を付けてください。` };
    }
    // 書き込めるかを、一時ファイルを作って消すことで確かめる
    try {
      const tmp = f.createFile('.docbot_check', 'ok', 'text/plain');
      tmp.setTrashed(true);
    } catch (e) {
      return { ok: false, detail: `フォルダ「${f.getName()}」に書き込めません。編集権限を付けてください。` };
    }
    return { ok: true, detail: `フォルダ「${f.getName()}」に接続しました`, name: f.getName() };
  }

  /**
   * フォルダをたどって一覧を作る（1回の実行の中ではキャッシュ）
   * @param maxDepth たどるフォルダの深さ（ルート直下のフォルダ＝1）。ファイルはたどったフォルダすべてから集める
   */
  walk_(maxDepth) {
    const depth = maxDepth || 4;
    if (this.walked && this.walked.depth >= depth) return this.walked;
    const folders = [], files = [];
    const visit = (folder, base, d) => {
      const fit = folder.getFiles();
      while (fit.hasNext() && files.length < 1500) {
        const f = fit.next();
        files.push({ path: joinPath_(base, f.getName()), id: f.getId(), mime: f.getMimeType(), size: f.getSize(), url: f.getUrl(), updated: f.getLastUpdated().getTime() });
      }
      if (d >= depth) return;
      const dit = folder.getFolders();
      while (dit.hasNext() && folders.length < 500) {
        const sub = dit.next();
        if (/^\./.test(sub.getName())) continue;
        const path = joinPath_(base, sub.getName());
        folders.push({ path, id: sub.getId() });
        visit(sub, path, d + 1);
      }
    };
    visit(this.root_(), '', 0);
    this.walked = { depth, folders, files };
    return this.walked;
  }

  listFolders(maxDepth) {
    const d = maxDepth || 3;
    return this.walk_(d).folders.map(f => f.path).filter(p => p.split('/').length <= d);
  }

  /** maxDepth: prefix からのファイルの深さ（直下のファイル＝1） */
  listFiles(prefix, opts) {
    const root = trimSlashes_(prefix);
    const rootDepth = root ? root.split('/').length : 0;
    const maxDepth = (opts && opts.maxDepth) || 4;
    return this.walk_(rootDepth + maxDepth - 1).files
      .filter(f => (!root || f.path.indexOf(root + '/') === 0) && f.path.split('/').length - rootDepth <= maxDepth);
  }

  /** パス → フォルダ。create=true なら途中のフォルダを作る（1回の実行の中ではキャッシュ） */
  folderAt_(dir, create) {
    this.folderMemo = this.folderMemo || {};
    const key = trimSlashes_(dir);
    if (this.folderMemo[key]) return this.folderMemo[key];
    let cur = this.root_();
    for (const seg of key.split('/').filter(Boolean)) {
      const it = cur.getFoldersByName(seg);
      if (it.hasNext()) { cur = it.next(); continue; }
      if (!create) return null;
      cur = cur.createFolder(seg);
    }
    return (this.folderMemo[key] = cur);
  }

  fileAt_(path) {
    const folder = this.folderAt_(dirname_(path), false);
    if (!folder) return null;
    const it = folder.getFilesByName(basename_(path));
    return it.hasNext() ? it.next() : null;
  }

  folderUrl(path) { const f = this.folderAt_(path, false); return f ? f.getUrl() : ''; }

  existingPaths(paths) {
    const out = {};
    paths.forEach(p => { if (this.fileAt_(p)) out[p] = true; });
    return out;
  }

  webUrl(path) { const f = this.fileAt_(path); return f ? f.getUrl() : ''; }

  read_(id, mime) {
    if (mime === GDOC_MIME) {
      for (const type of ['text/markdown', 'text/plain']) {
        const r = http_(`https://www.googleapis.com/drive/v3/files/${id}/export?mimeType=${encodeURIComponent(type)}&supportsAllDrives=true`,
          { headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() }, allowError: true, retry: 1 });
        if (r.ok) return r.text;
      }
      return null;
    }
    return DriveApp.getFileById(id).getBlob().getDataAsString('UTF-8');
  }

  readFile(path) {
    const f = this.fileAt_(path);
    return f ? this.read_(f.getId(), f.getMimeType()) : null;
  }

  readEntries(files) {
    return files.map(f => { try { return this.read_(f.id, f.mime); } catch (e) { console.warn('drive read', f.path, e.message); return null; } });
  }

  /**
   * files: [{path, content}]（テキスト）か [{path, blob}] / [{path, copyFrom: DriveファイルID}]
   * 同じ名前のファイルがあれば、テキストは中身を上書き、それ以外は古い方をゴミ箱へ移して置き換える。
   * opts.state / opts.deadline を渡すと、時間切れのとき null を返し、次回は続きから進める
   */
  writeFiles(files, message, opts) {
    opts = opts || {};
    const state = opts.state || {};
    state.done = state.done || {};
    const out = [];
    for (const f of files) {
      if (state.done[f.path]) { out.push({ path: f.path, url: state.done[f.path] }); continue; }
      if (opts.deadline && Date.now() > opts.deadline) return null;
      const folder = this.folderAt_(dirname_(f.path), true);
      const name = basename_(f.path);
      const it = folder.getFilesByName(name);
      const old = it.hasNext() ? it.next() : null;
      let file;
      if (f.content !== undefined) {
        if (old) { old.setContent(f.content); file = old; } else { file = folder.createFile(name, f.content, 'text/markdown'); }
      } else {
        if (old) old.setTrashed(true);
        file = f.copyFrom ? DriveApp.getFileById(f.copyFrom).makeCopy(name, folder) : folder.createFile(f.blob.setName(name));
      }
      state.done[f.path] = file.getUrl();
      out.push({ path: f.path, url: file.getUrl() });
    }
    this.walked = null;
    return out;
  }

  /** within: 検索するフォルダ（相対パス）。空なら全体 */
  search(keywords, opts) {
    opts = opts || {};
    const kws = normKeywords_(keywords);
    const within = opts.within || [];
    const allow = opts.allow || (() => true); // アクセス制限（(相対パス) => 真偽）
    const inScope = p => (!within.length || within.some(w => p.indexOf(w + '/') === 0)) && allow(p);
    const files = this.walk_(4).files.filter(f =>
      inScope(f.path) && (f.mime === GDOC_MIME || (isTextPath_(f.path) && f.size < 300000)) && !/^\./.test(basename_(f.path)));
    if (!files.length) return [];

    // 全文検索で当たったファイル（範囲内のものだけ）＋ファイル名で当たったもの＋新しいもの
    const byId = {};
    files.forEach(f => { byId[f.id] = f; });
    const hit = {};
    kws.slice(0, 4).forEach(k => {
      try {
        const it = DriveApp.searchFiles(`fullText contains '${k.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}' and trashed = false`);
        let n = 0;
        while (it.hasNext() && n++ < 100) { const id = it.next().getId(); if (byId[id]) hit[id] = true; }
      } catch (e) { console.warn('drive fulltext', e.message); }
    });
    const picked = files
      .map(f => ({ f, s: (hit[f.id] ? 10 : 0) + scoreDoc_(f.path, '', kws), t: f.updated }))
      .sort((a, b) => (b.s - a.s) || (b.t - a.t))
      .slice(0, 30)
      .map(x => x.f);
    const texts = this.readEntries(picked);
    return rankDocs_(picked.map((f, i) => ({ path: f.path, url: f.url, text: texts[i] })), kws, opts.limit);
  }
}

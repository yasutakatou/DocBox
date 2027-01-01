// GASとSlack・Geminiを模擬して、DocBotの一連の流れを通しで動かすテスト用ハーネス
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');
const zlib = require('zlib');

/* ── Blob（GASのBlobの模擬） ── */
const signed = buf => Array.from(buf).map(b => (b > 127 ? b - 256 : b));
const toBuf = d => (Buffer.isBuffer(d) ? d : Array.isArray(d) ? Buffer.from(d.map(b => b & 255)) : Buffer.from(String(d === undefined ? '' : d), 'utf8'));
function decode(buf, cs) { return /shift_jis/i.test(cs || '') ? new TextDecoder('shift_jis').decode(buf) : buf.toString('utf8'); }
function mkBlob(data, mime, name) {
  const b = { _buf: toBuf(data), _mime: mime || 'application/octet-stream', _name: name || null };
  b.getBytes = () => signed(b._buf);
  b.getDataAsString = cs => decode(b._buf, cs);
  b.setDataFromString = (str) => { b._buf = Buffer.from(str, 'utf8'); return b; };
  b.getName = () => b._name; b.setName = n => { b._name = n; return b; };
  b.getContentType = () => b._mime; b.setContentType = m => { b._mime = m; return b; };
  return b;
}

function makeEnv(gasDir, opts) {
  opts = opts || {};
  const props = { script: {}, user: {} };
  const propStore = (o) => ({
    getProperty: k => (k in o ? o[k] : null), setProperty: (k, v) => { o[k] = String(v); },
    deleteProperty: k => { delete o[k]; }, getKeys: () => Object.keys(o),
  });
  const cache = {};
  const triggers = [];
  let clock = Date.parse('2026-12-20T03:00:00Z');

  /* ── Drive（メモリ上） ── */
  const drive = { items: {}, seq: 0 };
  const newId = () => 'id' + String(++drive.seq).padStart(28, '0');
  function folderObj(id) {
    const it = drive.items[id];
    if (!it || it.kind !== 'folder') throw new Error('No folder ' + id);
    const children = () => Object.values(drive.items).filter(x => x.parent === id && !x.trashed);
    const iter = arr => { let i = 0; return { hasNext: () => i < arr.length, next: () => arr[i++] }; };
    return {
      getId: () => id, getName: () => it.name, setName: n => { it.name = n; },
      createFolder: name => { const nid = newId(); drive.items[nid] = { kind: 'folder', name, parent: id }; return folderObj(nid); },
      createFile: (name, content, mime) => {
        const nid = newId();
        if (name && typeof name === 'object') { const bl = name; drive.items[nid] = { kind: 'file', name: bl.getName() || 'blob', parent: id, data: bl._buf, mime: bl.getContentType(), updated: clock, desc: '' }; }
        else drive.items[nid] = { kind: 'file', name, parent: id, data: Buffer.from(String(content), 'utf8'), mime: mime || 'text/plain', updated: clock, desc: '' };
        return fileObj(nid);
      },
      setTrashed: t => { it.trashed = t; }, getUrl: () => 'https://drive.google.com/drive/folders/' + id,
      getFoldersByName: n => iter(children().filter(x => x.kind === 'folder' && x.name === n).map(x => folderObj(idOf(x)))),
      getFilesByName: n => iter(children().filter(x => x.kind === 'file' && x.name === n).map(x => fileObj(idOf(x)))),
      getFiles: () => iter(children().filter(x => x.kind === 'file').map(x => fileObj(idOf(x)))),
      getFolders: () => iter(children().filter(x => x.kind === 'folder').map(x => folderObj(idOf(x)))),
    };
  }
  const idOf = x => Object.keys(drive.items).find(k => drive.items[k] === x);
  const textOf = it => it.data.toString('utf8');
  function fileObj(id) {
    const it = drive.items[id];
    if (!it || it.kind !== 'file') throw new Error('No file ' + id);
    return {
      getId: () => id, getName: () => it.name, getMimeType: () => it.mime, getSize: () => it.data.length,
      getUrl: () => 'https://drive.google.com/file/d/' + id, getLastUpdated: () => new Date(it.updated),
      getBlob: () => mkBlob(it.data, it.mime, it.name), setContent: c => { it.data = Buffer.from(String(c), 'utf8'); it.updated = clock; },
      makeCopy: (name, folder) => { const nid = newId(); drive.items[nid] = Object.assign({}, it, { name, parent: folder.getId(), updated: clock }); return fileObj(nid); },
      moveTo: folder => { it.parent = folder.getId(); },
      setDescription: d => { it.desc = d; }, getDescription: () => it.desc, setTrashed: t => { it.trashed = t; },
    };
  }
  const rootId = newId(); drive.items[rootId] = { kind: 'folder', name: 'MyDrive', parent: null };
  const DriveApp = {
    getFolderById: id => { ctx.__ops++; return folderObj(id); }, getFileById: id => { ctx.__ops++; return fileObj(id); },
    createFolder: name => folderObj(rootId).createFolder(name),
    searchFiles: q => {
      const term = (q.match(/fullText contains '(.*)' and/) || [])[1].replace(/\\'/g, "'");
      const arr = Object.keys(drive.items).filter(k => drive.items[k].kind === 'file' && !drive.items[k].trashed && textOf(drive.items[k]).toLowerCase().includes(term.toLowerCase())).map(fileObj);
      let i = 0; return { hasNext: () => i < arr.length, next: () => arr[i++] };
    },
  };

  /* ── スプレッドシート（メモリ上） ── */
  function mkSheet(name) {
    const sh = { name, data: [] };
    const empty = v => v === '' || v === null || v === undefined;
    sh.getName = () => sh.name; sh.setName = n => { sh.name = n; return sh; };
    sh.getLastRow = () => { let n = sh.data.length; while (n > 0 && (sh.data[n - 1] || []).every(empty)) n--; return n; };
    sh.getRange = (r, c, nr, nc) => {
      nr = nr || 1; nc = nc || 1;
      const rg = {
        getValues: () => Array.from({ length: nr }, (_, i) => Array.from({ length: nc }, (_, j) => { const row = sh.data[r - 1 + i] || []; const v = row[c - 1 + j]; return v === undefined ? '' : v; })),
        setValues: vals => { vals.forEach((row, i) => { const R = r - 1 + i; sh.data[R] = sh.data[R] || []; row.forEach((v, j) => { sh.data[R][c - 1 + j] = v; }); }); return rg; },
        setValue: v => rg.setValues([[v]]),
      };
      ['setFontWeight', 'setBackground', 'setNote', 'setDataValidation', 'insertCheckboxes'].forEach(m => { rg[m] = () => rg; });
      return rg;
    };
    sh.appendRow = row => { sh.data[sh.getLastRow()] = row.slice(); return sh; };
    sh.deleteRow = r => { sh.data.splice(r - 1, 1); return sh; };
    sh.setFrozenRows = () => sh; sh.setColumnWidth = () => sh;
    return sh;
  }
  function mkBook(id, name) {
    const ss = { _sheets: [mkSheet('シート1')], editors: [] };
    ss.getId = () => id; ss.getName = () => name; ss.getUrl = () => 'https://docs.google.com/spreadsheets/d/' + id;
    ss.getSheets = () => ss._sheets; ss.getSheetByName = n => ss._sheets.find(x => x.name === n) || null;
    ss.insertSheet = n => { const sh = mkSheet(n); ss._sheets.push(sh); return sh; };
    ss.addEditor = e => { ss.editors.push(e); return ss; };
    return ss;
  }

  /* ── Slack・Gemini・HTTP の記録 ── */
  const slackCalls = [];
  let tsSeq = 1000;
  const ctx = {
    console: { log: () => {}, warn: (...a) => ctx.__warns.push(a.join(' ')), error: (...a) => ctx.__errors.push(a.map(x => (x && x.stack) || x).join(' ')) },
    __warns: [], __errors: [],
    PropertiesService: { getScriptProperties: () => propStore(props.script), getUserProperties: () => propStore(props.user) },
    CacheService: { getScriptCache: () => ({ get: k => (k in cache ? cache[k] : null), put: (k, v) => { if (String(v).length > 100000) throw new Error('cache too big'); cache[k] = v; }, remove: k => { delete cache[k]; } }) },
    LockService: { getScriptLock: () => ({ waitLock: () => {}, releaseLock: () => {} }) },
    ScriptApp: {
      getProjectTriggers: () => triggers.slice(),
      deleteTrigger: t => { const i = triggers.indexOf(t); if (i >= 0) triggers.splice(i, 1); },
      newTrigger: fn => ({ timeBased: () => ({ after: () => ({ create: () => triggers.push({ getHandlerFunction: () => fn }) }), everyMinutes: () => ({ create: () => triggers.push({ getHandlerFunction: () => fn }) }) }) }),
      getService: () => ({ getUrl: () => 'https://script.google.com/macros/s/X/exec' }), getOAuthToken: () => 'tok',
    },
    Session: { getEffectiveUser: () => ({ getEmail: () => 'me@example.com' }) },
    Utilities: {
      getUuid: () => crypto.randomUUID(),
      formatDate: (d, tz, p) => { const x = new Date(d.getTime() + 9 * 3600e3).toISOString(); return p.replace('yyyy', x.slice(0, 4)).replace('MM', x.slice(5, 7)).replace('dd', x.slice(8, 10)).replace('HH', x.slice(11, 13)).replace('mm', x.slice(14, 16)).replace('ss', x.slice(17, 19)); },
      DigestAlgorithm: { MD5: 'md5', SHA_256: 'sha256' }, Charset: { UTF_8: 'utf8' },
      computeDigest: (alg, s) => Array.from(crypto.createHash(alg).update(String(s), 'utf8').digest()).map(b => (b > 127 ? b - 256 : b)),
      sleep: () => {}, base64Encode: s => toBuf(s).toString('base64'),
      newBlob: (data, mime, name) => mkBlob(data, mime, name),
      ungzip: blob => mkBlob(zlib.gunzipSync(blob._buf)),
    },
    ContentService: { MimeType: { TEXT: 'text', JSON: 'json' }, createTextOutput: s => ({ body: s, setMimeType(m) { this.mime = m; return this; } }) },
    UrlFetchApp: {
      fetch: (url, params) => ctx.__fetch(url, params),
      fetchAll: reqs => reqs.map(r => ctx.__fetch(r.url, r)),
    },
    XmlService: {}, DriveApp,
    SpreadsheetApp: {
      create: name => {
        const f = folderObj(rootId).createFile(name, '', 'application/vnd.google-apps.spreadsheet');
        const ss = mkBook(f.getId(), name);
        ctx.__sheets[f.getId()] = ss;
        if (name === 'DocBot_監査ログ') ctx.__auditRows = ss._sheets[0].data;
        return ss;
      },
      openById: id => { ctx.__ops++; const ss = ctx.__sheets[id]; if (!ss || ctx.__brokenSheets.includes(id)) throw new Error('Spreadsheet not found: ' + id); return ss; },
      newDataValidation: () => { const v = { requireValueInList: () => v, setAllowInvalid: () => v, build: () => ({}) }; return v; },
    },
    __brokenSheets: [], __ops: 0, // __ops: Drive・スプレッドシートを開いた回数（モーダル送信が軽いかの確認用）
    __sheets: {}, __auditRows: [],
  };
  ctx.__fetch = (url) => ({ getResponseCode: () => 200, getContentText: () => '{}', getAllHeaders: () => ({}), getBlob: () => mkBlob('') });
  vm.createContext(ctx);
  // GASと同じく、ファイルを1つずつ別々のスクリプトとして順に読み込む（opts.order で順番を変えられる）
  let files = fs.readdirSync(gasDir).filter(f => f.endsWith('.gs')).sort();
  if (opts.order) files = opts.order(files);
  files.forEach(f => vm.runInContext(fs.readFileSync(path.join(gasDir, f), 'utf8'), ctx, { filename: f }));

  // Slack API とアップロードを記録だけする
  ctx.__slack = (method, params) => {
    const flat = {};
    Object.keys(params || {}).forEach(k => { const v = params[k]; if (v === undefined || v === null || v === '') return; flat[k] = typeof v === 'object' && method !== 'response_url' ? JSON.stringify(v) : v; });
    slackCalls.push({ method, params: method === 'response_url' ? JSON.parse(JSON.stringify(params)) : flat, ops: ctx.__ops });
    // Slackに送る画面はすべて Block Kit の決まりに合っているか確かめる（違反は想定外のエラーとして記録）
    const surface = /^views\.(open|update)$/.test(method) ? 'modal' : method === 'views.publish' ? 'home' : 'message';
    const blocks = params && (params.view ? params.view.blocks : params.blocks);
    if (Array.isArray(blocks)) checkBlocks(blocks, surface).forEach(e => ctx.__errors.push(`Block Kit 違反（${method}）: ${e}`));
    if (method === 'chat.postMessage') return { ok: true, ts: String(++tsSeq), channel: params.channel };
    if (method === 'files.getUploadURLExternal') return { ok: true, upload_url: 'https://files.slack.com/up', file_id: 'F1' };
    if (method === 'auth.test') return { ok: true, user_id: 'UBOT', team: 'T', user: 'docbot' };
    if (method === 'views.open') return { ok: true, view: { id: 'V' + (++tsSeq) } };
    if (ctx.__slackHook) { const r = ctx.__slackHook(method, params); if (r) return r; }
    return { ok: true };
  };
  vm.runInContext(`Slack.api = (m, p) => __slack(m, p); Slack.respond = (u, b) => __slack('response_url', b);`, ctx);

  return {
    ctx, props, cache, triggers, drive, DriveApp, slackCalls, rootId,
    run: code => vm.runInContext(code, ctx),
    folder: (name, parentId) => folderObj(parentId || rootId).createFolder(name),
    file: (folderId, name, content) => folderObj(folderId).createFile(name, content, name.endsWith('.md') ? 'text/markdown' : 'text/plain'),
    mkBlob, textOf,
    /** いちばん新しいモーダル（「読み込んでいます…」で開いてから差し替えたものも含む） */
    lastView: () => { const c = slackCalls.filter(c => c.method === 'views.open' || c.method === 'views.update').slice(-1)[0]; return c ? JSON.parse(c.params.view) : null; },
    /** モーダル送信の応答が「受け付けました」か */
    isAck: res => { try { const b = JSON.parse(res.body); return b.response_action === 'update'; } catch (e) { return false; } },
    findPath: (folderId, p) => {
      let cur = folderId;
      for (const seg of p.split('/')) {
        const k = Object.keys(drive.items).find(k => drive.items[k].parent === cur && drive.items[k].name === seg && !drive.items[k].trashed);
        if (!k) return null;
        cur = k;
      }
      const it = drive.items[cur];
      return Object.assign({ get content() { return it.data ? it.data.toString('utf8') : undefined; } }, it);
    },
    runWorker: () => { let n = 0; while (triggers.some(t => t.getHandlerFunction() === 'runWorker') && n++ < 20) vm.runInContext('runWorker()', ctx); },
  };
}

/* ── Block Kit の制約チェック ── */
function checkBlocks(blocks, surface) {
  const errs = [];
  const max = surface === 'message' ? 50 : 100;
  if (blocks.length > max) errs.push(`blocks ${blocks.length} > ${max}`);
  const txt = (t, lim, where) => { if (t && t.text && t.text.length > lim) errs.push(`${where} text ${t.text.length} > ${lim}`); };
  const checkEl = (e, where) => {
    if (e.type === 'button') { txt(e.text, 75, where + ' button'); if (e.value && e.value.length > 2000) errs.push(where + ' button value long'); }
    const opts = e.options || [].concat(...(e.option_groups || []).map(g => g.options));
    if (opts.length > 100) errs.push(`${where} options ${opts.length} > 100`);
    if (e.option_groups) e.option_groups.forEach(g => txt(g.label, 75, where + ' group'));
    opts.forEach(o => { txt(o.text, 75, where + ' option'); if (o.value && o.value.length > 150) errs.push(`${where} option value ${o.value.length}`); });
    if (e.initial_option && !opts.some(o => o.value === e.initial_option.value)) errs.push(where + ' initial_option not in options');
  };
  blocks.forEach((b, i) => {
    const w = `#${i}(${b.type})`;
    // メッセージでは、複数選択・チェックボックス・ラジオボタンを使わない（Slackが invalid_blocks で受け付けないことがある）
    if (surface === 'message') {
      (b.elements || []).concat(b.accessory ? [b.accessory] : []).concat(b.element ? [b.element] : [])
        .filter(e => /^(multi_|checkboxes$|radio_buttons$)/.test(e.type || ''))
        .forEach(e => errs.push(`${w} not allowed in messages: ${e.type}`));
      if (b.type === 'input') errs.push(`${w} input block in a message`);
    }
    if (b.text) txt(b.text, 3000, w);
    if (b.type === 'header') txt(b.text, 150, w);
    if (b.accessory) {
      checkEl(b.accessory, w);
      if (b.type !== 'section') errs.push(`${w} accessory is only for section`);
    }
    if (b.type === 'actions') {
      if (b.elements.length > 25) errs.push(w + ' too many elements');
      // 複数選択メニュー（multi_*）は actions ブロックでは使えない（section の accessory か input だけ）
      b.elements.filter(e => /^multi_/.test(e.type)).forEach(e => errs.push(`${w} unsupported element in actions: ${e.type}`));
      const ids = b.elements.map(e => e.action_id);
      if (new Set(ids).size !== ids.length) errs.push(`${w} duplicate action_id ${ids}`);
      b.elements.forEach(e => checkEl(e, w));
    }
    if (b.type === 'input') { checkEl(b.element, w); txt(b.label, 2000, w); }
    if (b.type === 'context') b.elements.forEach(e => txt(e, 3000, w));
  });
  return errs;
}

module.exports = { makeEnv, checkBlocks, mkBlob };

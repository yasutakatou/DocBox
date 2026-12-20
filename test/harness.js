// GASとSlack・Geminiを模擬して、DocBotの一連の流れを通しで動かすテスト用ハーネス
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');

function makeEnv(gasDir) {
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
      createFile: (name, content, mime) => { const nid = newId(); drive.items[nid] = { kind: 'file', name, parent: id, content: String(content), mime: mime || 'text/plain', updated: clock, desc: '' }; return fileObj(nid); },
      getFoldersByName: n => iter(children().filter(x => x.kind === 'folder' && x.name === n).map(x => folderObj(idOf(x)))),
      getFilesByName: n => iter(children().filter(x => x.kind === 'file' && x.name === n).map(x => fileObj(idOf(x)))),
      getFiles: () => iter(children().filter(x => x.kind === 'file').map(x => fileObj(idOf(x)))),
      getFolders: () => iter(children().filter(x => x.kind === 'folder').map(x => folderObj(idOf(x)))),
    };
  }
  const idOf = x => Object.keys(drive.items).find(k => drive.items[k] === x);
  function fileObj(id) {
    const it = drive.items[id];
    if (!it || it.kind !== 'file') throw new Error('No file ' + id);
    return {
      getId: () => id, getName: () => it.name, getMimeType: () => it.mime, getSize: () => Buffer.byteLength(it.content),
      getUrl: () => 'https://drive.google.com/file/d/' + id, getLastUpdated: () => new Date(it.updated),
      getBlob: () => ({ getDataAsString: () => it.content }), setContent: c => { it.content = String(c); it.updated = clock; },
      setDescription: d => { it.desc = d; }, getDescription: () => it.desc, setTrashed: t => { it.trashed = t; },
    };
  }
  const rootId = newId(); drive.items[rootId] = { kind: 'folder', name: 'MyDrive', parent: null };
  const DriveApp = {
    getFolderById: id => folderObj(id), getFileById: id => fileObj(id),
    createFolder: name => folderObj(rootId).createFolder(name),
    searchFiles: q => {
      const term = (q.match(/fullText contains '(.*)' and/) || [])[1].replace(/\\'/g, "'");
      const arr = Object.keys(drive.items).filter(k => drive.items[k].kind === 'file' && !drive.items[k].trashed && drive.items[k].content.toLowerCase().includes(term.toLowerCase())).map(fileObj);
      let i = 0; return { hasNext: () => i < arr.length, next: () => arr[i++] };
    },
  };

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
      sleep: () => {}, base64Encode: s => Buffer.from(s).toString('base64'),
      newBlob: () => { let data = ''; const b = { setDataFromString: s => { data = s; return b; }, getBytes: () => Array.from(Buffer.from(data)) }; return b; },
    },
    ContentService: { MimeType: { TEXT: 'text', JSON: 'json' }, createTextOutput: s => ({ body: s, setMimeType(m) { this.mime = m; return this; } }) },
    UrlFetchApp: {
      fetch: (url, params) => ctx.__fetch(url, params),
      fetchAll: reqs => reqs.map(r => ctx.__fetch(r.url, r)),
    },
    XmlService: {}, DriveApp,
  };
  ctx.__fetch = (url) => ({ getResponseCode: () => 200, getContentText: () => '{}', getAllHeaders: () => ({}) });
  vm.createContext(ctx);
  const files = fs.readdirSync(gasDir).filter(f => f.endsWith('.gs')).sort();
  const src = files.map(f => fs.readFileSync(path.join(gasDir, f), 'utf8')).join('\n;\n');
  vm.runInContext(src, ctx, { filename: 'gas-all.js' });

  // Slack API とアップロードを記録だけする
  ctx.__slack = (method, params) => {
    const flat = {};
    Object.keys(params || {}).forEach(k => { const v = params[k]; if (v === undefined || v === null || v === '') return; flat[k] = typeof v === 'object' && method !== 'response_url' ? JSON.stringify(v) : v; });
    slackCalls.push({ method, params: method === 'response_url' ? JSON.parse(JSON.stringify(params)) : flat });
    if (method === 'chat.postMessage') return { ok: true, ts: String(++tsSeq), channel: params.channel };
    if (method === 'files.getUploadURLExternal') return { ok: true, upload_url: 'https://files.slack.com/up', file_id: 'F1' };
    return { ok: true };
  };
  vm.runInContext(`Slack.api = (m, p) => __slack(m, p); Slack.respond = (u, b) => __slack('response_url', b);`, ctx);

  return {
    ctx, props, cache, triggers, drive, DriveApp, slackCalls, rootId,
    run: code => vm.runInContext(code, ctx),
    folder: (name, parentId) => folderObj(parentId || rootId).createFolder(name),
    file: (folderId, name, content) => folderObj(folderId).createFile(name, content, name.endsWith('.md') ? 'text/markdown' : 'text/plain'),
    findPath: (folderId, p) => {
      let cur = folderId;
      for (const seg of p.split('/')) {
        const k = Object.keys(drive.items).find(k => drive.items[k].parent === cur && drive.items[k].name === seg && !drive.items[k].trashed);
        if (!k) return null;
        cur = k;
      }
      return drive.items[cur];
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
    if (b.text) txt(b.text, 3000, w);
    if (b.type === 'header') txt(b.text, 150, w);
    if (b.accessory) checkEl(b.accessory, w);
    if (b.type === 'actions') {
      if (b.elements.length > 25) errs.push(w + ' too many elements');
      const ids = b.elements.map(e => e.action_id);
      if (new Set(ids).size !== ids.length) errs.push(`${w} duplicate action_id ${ids}`);
      b.elements.forEach(e => checkEl(e, w));
    }
    if (b.type === 'input') { checkEl(b.element, w); txt(b.label, 2000, w); }
    if (b.type === 'context') b.elements.forEach(e => txt(e, 3000, w));
  });
  return errs;
}

module.exports = { makeEnv, checkBlocks };

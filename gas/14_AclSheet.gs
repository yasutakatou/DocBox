/**
 * 14_AclSheet.gs
 * アクセス制限の正本：Googleスプレッドシート「DocBot_アクセス制限」
 *
 *  - 管理者は表を直接編集できる（まとめて編集・並べ替え・コピー、版の履歴で元に戻す）
 *  - Slackのホームタブからの追加・編集・解除も、同じ表に書き込む
 *  - Botは表を読んでルールにする（10分キャッシュ。5分毎のウォッチドッグで読み直し、Slackからの変更はすぐ反映）
 *  - 読めない行は「管理者だけが使える」状態にし（入力ミスで制限が外れないように）、表の「状態」欄と管理者へのDMで知らせる
 *  - 表での変更は監査ログに「表の編集」として記録する
 *
 * 表の列
 *   案件 | 置き場 | フォルダ | 許可ユーザー | 許可グループ | 使えるチャンネル | 保存も制限 | メモ | 状態 | 案件ID | 置き場ID
 *   （状態・案件ID・置き場ID は Bot が記入する）
 */

const ACL_HEADERS = ['案件', '置き場', 'フォルダ', '許可ユーザー', '許可グループ', '使えるチャンネル', '保存も制限', 'メモ', '状態（Botが記入）', '案件ID（Botが記入）', '置き場ID（Botが記入）'];
const AC = { PROJECT: 0, LOC: 1, FOLDER: 2, USERS: 3, GROUPS: 4, CHANNELS: 5, WRITE: 6, MEMO: 7, STATUS: 8, PID: 9, LID: 10 };
const ACL_NOTES = [
  '案件名（Slackのホームタブに出ている名前）',
  '置き場の表示名（ホームタブに出ている名前）かURL。案件の置き場が1つなら空欄でも可',
  '置き場の中のフォルダ（例: docs/設計）。空欄なら置き場全体。下のフォルダにも効きます',
  'SlackのメンバーIDかメールアドレス。複数ならカンマか改行で区切る。例: U0123ABCD、taro@example.com',
  'Slackのユーザーグループ。例: @dev-team。複数ならカンマか改行で区切る',
  'この中でだけ検索できるチャンネル。例: #proj-secret か C0123ABCD。空欄ならBotとのDMだけ',
  '○ を入れると、このフォルダへの保存も許可した人だけになります（TRUE・はい でも可）',
  '自由記入（Botは読みません）',
  'Botが読み取った結果。⚠️ の行は「管理者だけが使える」状態になっています',
  'Botが記入します（案件名を変えても行が外れないように）',
  'Botが記入します（置き場の表示名を変えても行が外れないように）',
];

const AclStore = {
  CACHE_KEY: 'acl_all_v2',
  LKG_KEY: 'acl_all_lkg_v2',  // 表が読めなくなったときに使う、最後に読めた内容
  TTL: 600,

  /* ───────── 表 ───────── */
  sheetId_() { return Props.get('ACL_SHEET_ID') || Store.get('ACL_SHEET_ID'); },
  legacyKeys_() { return Store.keys().filter(k => /^ACL_p[a-f0-9]{12}$/.test(k)); },

  /** 表を開く。まだ無ければ作り、以前の保存場所（ユーザープロパティ）のルールを引き継ぐ */
  book_() {
    const id = this.sheetId_();
    if (id) return SpreadsheetApp.openById(id); // 開けなければ例外（→ 呼び出し側で「全体を管理者だけ」にする）
    return withLock_(() => {
      const again = Store.get('ACL_SHEET_ID');
      if (again) return SpreadsheetApp.openById(again);
      const ss = SpreadsheetApp.create('DocBot_アクセス制限');
      try { DriveApp.getFileById(ss.getId()).moveTo(getRootFolder_()); } catch (e) { console.warn(e); }
      const sh = ss.getSheets()[0];
      sh.setName('アクセス制限');
      sh.getRange(1, 1, 1, ACL_HEADERS.length).setValues([ACL_HEADERS]).setFontWeight('bold').setBackground('#e8eaf6');
      ACL_NOTES.forEach((n, i) => sh.getRange(1, i + 1).setNote(n));
      sh.setFrozenRows(1);
      // 「保存も制限」は ○ を選ぶプルダウン（チェックボックスだと空行にも FALSE が入り、行の追加位置がずれるため）
      sh.getRange(2, AC.WRITE + 1, 499, 1).setDataValidation(SpreadsheetApp.newDataValidation().requireValueInList(['○'], true).setAllowInvalid(true).build());
      sh.getRange(1, AC.STATUS + 1, 500, 3).setBackground('#f1f3f4');
      [120, 160, 180, 240, 160, 180, 90, 160, 260, 120, 110].forEach((w, i) => sh.setColumnWidth(i + 1, w));
      const help = ss.insertSheet('使い方');
      help.getRange(1, 1, ACL_HELP.length, 1).setValues(ACL_HELP.map(x => [x]));
      help.setColumnWidth(1, 900);
      this.migrateLegacy_(sh);
      Store.set('ACL_SHEET_ID', ss.getId());
      this.shareWithAdmins_(ss);
      return ss;
    });
  },
  sheet_() {
    const ss = this.book_();
    return ss.getSheetByName('アクセス制限') || ss.getSheets()[0];
  },
  url() { const id = this.sheetId_(); return id ? `https://docs.google.com/spreadsheets/d/${id}/edit` : ''; },

  /** 以前の保存場所（ACL_<案件ID>）のルールを表に移す */
  migrateLegacy_(sh) {
    this.legacyKeys_().forEach(k => {
      const pid = k.slice(4);
      const p = Registry.get(pid);
      ((Store.getJson(k) || {}).rules || []).forEach(r => {
        const loc = p && findLocation_(p, r.l);
        sh.appendRow([p ? p.name : pid, loc ? loc.label : r.l, r.p || '', (r.users || []).join('\n'), (r.groups || []).map(g => '@' + g.handle).join('\n'),
          (r.channels || []).join('\n'), r.write ? '○' : '', '以前の設定から移行', '', pid, r.l]);
      });
      Store.del(k);
    });
  },

  /** 管理者（ADMIN_USER_IDS）に表の編集権限を付ける（Slackのメールアドレスを使う） */
  shareWithAdmins_(ss) {
    const done = [];
    String(Props.get('ADMIN_USER_IDS', '')).split(/[\s,]+/).filter(Boolean).forEach(uid => {
      try {
        const email = Slack.api('users.info', { user: uid }).user.profile.email;
        if (email) { ss.addEditor(email); done.push(email); }
      } catch (e) { console.warn('share acl sheet', uid, e.message); }
    });
    return done;
  },

  /* ───────── 読み込み ───────── */
  read_() {
    const sh = this.sheet_();
    const last = sh.getLastRow();
    if (last < 2) return [];
    return sh.getRange(2, 1, last - 1, ACL_HEADERS.length).getValues().map((v, i) => ({ row: i + 2, v }));
  },

  /** 全ルール。表を読めないときは、最後に読めた内容か、それも無ければ「全体を管理者だけ」にする */
  all() {
    const cache = CacheService.getScriptCache();
    const hit = cache.get(this.CACHE_KEY);
    if (hit) return JSON.parse(hit);
    if (!this.sheetId_() && !this.legacyKeys_().length) return { rules: [], problems: [], at: Date.now() }; // まだ制限が1つも無い
    try {
      const all = this.parse_(this.read_());
      this.put_(all);
      return all;
    } catch (e) {
      console.error('acl sheet', e && e.stack || e);
      const lkg = cache.get(this.LKG_KEY);
      if (lkg) return JSON.parse(lkg);
      return {
        rules: [{ id: 'lockdown', row: 0, pid: '*', l: '*', p: '', users: [], groups: [], channels: [], write: true, failsafe: true, problems: ['アクセス制限の表を読めません：' + e.message] }],
        problems: [{ row: 0, msg: 'アクセス制限の表を読めないため、すべてのフォルダを管理者だけが使える状態にしています：' + e.message }], at: Date.now(), broken: true,
      };
    }
  },
  put_(all) {
    const json = JSON.stringify(all);
    if (json.length > 95000) { console.warn('acl rules too large for cache'); return; }
    const cache = CacheService.getScriptCache();
    cache.put(this.CACHE_KEY, json, this.TTL);
    cache.put(this.LKG_KEY, json, 21600);
  },
  invalidate() { CacheService.getScriptCache().remove(this.CACHE_KEY); },

  /** 表の行 → ルール。読めない部分は「管理者だけ」に倒す */
  parse_(rows) {
    const projects = Registry.list();
    const byId = {}, byName = {};
    projects.forEach(p => { byId[p.id] = p; byName[p.name] = p; });
    const rules = [];
    rows.forEach(({ row, v }) => {
      const cell = i => String(v[i] === null || v[i] === undefined ? '' : v[i]).trim();
      if (![AC.PROJECT, AC.LOC, AC.FOLDER, AC.USERS, AC.GROUPS, AC.CHANNELS].some(i => cell(i))) return; // 空行
      const errs = [], warns = [];

      const p = byId[cell(AC.PID)] || byName[cell(AC.PROJECT)] || null;
      if (!p) errs.push(cell(AC.PROJECT) ? `案件「${cell(AC.PROJECT)}」が見つかりません` : '案件が空欄です');
      let loc = null;
      if (p) {
        const srcs = p.sources || [];
        const want = cell(AC.LOC);
        loc = srcs.filter(l => l.id === cell(AC.LID))[0] ||
          (want ? srcs.filter(l => l.label === want || l.url === want || Locations.short(l) === want)[0] : (srcs.length === 1 ? srcs[0] : null)) || null;
        if (!loc) errs.push(want ? `置き場「${want}」が見つかりません` : '置き場が空欄です（案件に置き場が複数あります）');
      }
      let path = '';
      try { path = normalizeNewDir_(cell(AC.FOLDER)); } catch (e) { errs.push('フォルダ：' + e.message); }

      const unresolved = { users: 0, groups: 0, channels: 0 };
      const users = [], groups = [], channels = [];
      splitTokens_(v[AC.USERS]).forEach(t => {
        const id = pickSlackId_(t, 'UW');
        const email = (t.match(/[^\s<>()（）]+@[^\s<>()（）]+\.[A-Za-z]{2,}/) || [])[0];
        const uid = id || (email ? slackUserByEmail_(email) : '');
        if (uid) { if (users.indexOf(uid) < 0) users.push(uid); } else { unresolved.users++; warns.push(`ユーザー「${t}」が分かりません（SlackのメンバーIDかメールアドレスで書いてください）`); }
      });
      const tokensG = splitTokens_(v[AC.GROUPS]);
      const glist = tokensG.length ? (listUserGroups_().groups || []) : [];
      tokensG.forEach(t => {
        const id = pickSlackId_(t, 'S');
        const handle = t.replace(/^@/, '').replace(/\s*[(（].*$/, '').trim();
        const g = glist.filter(x => (id && x.id === id) || x.handle === handle)[0];
        if (g) { if (!groups.some(x => x.id === g.id)) groups.push({ id: g.id, handle: g.handle }); }
        else if (id) groups.push({ id, handle: handle || id });
        else { unresolved.groups++; warns.push(`ユーザーグループ「${t}」が見つかりません`); }
      });
      const tokensC = splitTokens_(v[AC.CHANNELS]);
      tokensC.forEach(t => {
        const id = pickSlackId_(t, 'CG');
        const cid = id || slackChannelsByName_()[t.replace(/^#/, '').replace(/\s*[(（].*$/, '').trim()];
        if (cid) { if (channels.indexOf(cid) < 0) channels.push(cid); }
        else { unresolved.channels++; warns.push(`チャンネル「${t}」が見つかりません（Botが参加していない非公開チャンネルはIDで書いてください）`); }
      });
      if (!errs.length && !users.length && !groups.length) warns.push('許可する人がいません（管理者だけが使えます）');

      const failsafe = errs.length > 0;
      rules.push({
        row, pid: p ? p.id : '*', l: loc ? loc.id : '*', p: path,
        users: failsafe ? [] : users, groups: failsafe ? [] : groups, channels: failsafe ? [] : channels,
        write: failsafe ? true : isTruthyCell_(v[AC.WRITE]), failsafe, problems: errs.concat(warns), unresolved,
        rawPid: cell(AC.PID), rawLid: cell(AC.LID), memo: cell(AC.MEMO),
      });
    });

    // 同じフォルダの行が複数あるときは、どれも「管理者だけ」にする
    const byKey = {};
    rules.forEach(r => { if (r.pid !== '*' && r.l !== '*') (byKey[r.pid + '|' + r.l + '|' + r.p] = byKey[r.pid + '|' + r.l + '|' + r.p] || []).push(r); });
    Object.keys(byKey).forEach(k => {
      const rs = byKey[k];
      if (rs.length < 2) return;
      rs.forEach(r => {
        r.failsafe = true; r.users = []; r.groups = []; r.channels = []; r.write = true;
        r.problems.unshift(`同じフォルダの行が複数あります（${rs.map(x => x.row + '行目').join('・')}）`);
      });
    });
    rules.forEach(r => {
      const dup = r.failsafe && r.pid !== '*' && r.l !== '*' && byKey[r.pid + '|' + r.l + '|' + r.p].length > 1;
      r.id = md5Hex_(r.pid + '|' + r.l + '|' + r.p + (r.pid === '*' || r.l === '*' || dup ? '|' + r.row : ''), 10);
    });
    const problems = rules.filter(r => r.problems.length).map(r => ({ row: r.row, msg: r.problems.join(' / '), failsafe: r.failsafe }));
    return { rules, problems, at: Date.now() };
  },

  statusText_(r) {
    if (!r.problems.length) return 'OK';
    return '⚠️ ' + r.problems.join(' / ') + (r.failsafe ? ' → 管理者だけが使える状態にしています' : '');
  },

  /* ───────── Slackの画面からの変更 ───────── */
  rowValues_(project, rule, memo) {
    const loc = findLocation_(project, rule.l);
    return [project.name, loc ? loc.label : '', rule.p || '', (rule.users || []).join('\n'), (rule.groups || []).map(g => '@' + g.handle).join('\n'),
      (rule.channels || []).join('\n'), rule.write ? '○' : '', memo || '', 'OK', project.id, rule.l];
  },

  /** 追加・編集（oldId の行を置き換える） */
  upsert(project, rule, oldId) {
    return withLock_(() => {
      const sh = this.sheet_();
      const all = this.parse_(this.read_());
      const old = oldId ? all.rules.filter(r => r.id === oldId)[0] : null;
      const values = this.rowValues_(project, rule, old ? old.memo : '');
      if (old) sh.getRange(old.row, 1, 1, ACL_HEADERS.length).setValues([values]); else sh.appendRow(values);
      this.invalidate();
      this.snapshotUpdate_(old ? [old.id] : [], [Object.assign({}, rule, { pid: project.id, id: md5Hex_(project.id + '|' + rule.l + '|' + rule.p, 10) })]);
    });
  },

  /** 条件に合う行を消す（下の行から消して行番号のずれを防ぐ） */
  removeWhere(pred) {
    return withLock_(() => {
      if (!this.sheetId_()) return 0;
      const sh = this.sheet_();
      const all = this.parse_(this.read_());
      const gone = all.rules.filter(pred).sort((a, b) => b.row - a.row);
      gone.forEach(r => sh.deleteRow(r.row));
      this.invalidate();
      this.snapshotUpdate_(gone.map(r => r.id), []);
      return gone.length;
    });
  },

  /* ───────── 定期メンテナンス（ウォッチドッグから） ───────── */
  /**
   * 表を読み直して、状態・案件ID・置き場IDを書き戻す。ユーザーとチャンネルは「名前 (ID)」の見やすい形に整える。
   * 表での変更を監査ログに残し、読めない行があれば管理者にDMで知らせる。
   */
  maintain() {
    if (!this.sheetId_() && !this.legacyKeys_().length) return;
    const rows = this.read_();
    const all = this.parse_(rows);
    this.put_(all);
    const sh = this.sheet_();
    const byRow = {};
    rows.forEach(x => { byRow[x.row] = x.v; });
    all.rules.forEach(r => {
      const v = byRow[r.row];
      const want = {};
      want[AC.STATUS] = this.statusText_(r);
      if (r.pid !== '*') want[AC.PID] = r.pid;
      if (r.l !== '*') want[AC.LID] = r.l;
      if (!r.failsafe) {
        if (!r.unresolved.users && r.users.length) want[AC.USERS] = r.users.map(u => { const n = slackUserName_(u); return n ? `${n} (${u})` : u; }).join('\n');
        if (!r.unresolved.groups && r.groups.length) want[AC.GROUPS] = r.groups.map(g => '@' + g.handle).join('\n');
        if (!r.unresolved.channels && r.channels.length) want[AC.CHANNELS] = r.channels.map(c => { const n = slackChannelName_(c); return n ? `#${n} (${c})` : c; }).join('\n');
      }
      Object.keys(want).forEach(col => {
        if (String(v[col] === null || v[col] === undefined ? '' : v[col]) !== String(want[col])) sh.getRange(r.row, Number(col) + 1).setValue(want[col]);
      });
    });
    this.auditDiff_(all);
    this.notifyProblems_(all);
  },

  sig_(r) { return JSON.stringify([r.users.slice().sort(), r.groups.map(g => g.id).sort(), r.channels.slice().sort(), !!r.write, !!r.failsafe]); },
  snapshot_() { return Store.getJson('ACL_SNAPSHOT') || {}; },
  snapshotUpdate_(removeIds, addRules) {
    const snap = this.snapshot_();
    removeIds.forEach(id => { delete snap[id]; });
    addRules.forEach(r => { snap[r.id] = this.sig_(Object.assign({ users: [], groups: [], channels: [] }, r)); });
    Store.setJson('ACL_SNAPSHOT', snap);
  },

  /** 表で直接変えた内容を監査ログへ（Slackからの変更は記録済みなので、スナップショットを先に更新している） */
  auditDiff_(all) {
    const prev = this.snapshot_();
    const next = {};
    const label = r => { const p = r.pid !== '*' && Registry.get(r.pid); return { p, d: p ? Acl.describe(p, r) : `（表の${r.row}行目・案件不明）` }; };
    all.rules.forEach(r => {
      next[r.id] = this.sig_(r);
      if (prev[r.id] === next[r.id]) return;
      const x = label(r);
      Audit.log(prev[r.id] ? 'アクセス制限の変更（表）' : 'アクセス制限の追加（表）', x.p, '表の編集', x.d, r.failsafe ? '管理者だけに制限' : '反映',
        `ユーザー ${r.users.join(' ') || 'なし'}／グループ ${r.groups.map(g => '@' + g.handle).join(' ') || 'なし'}／チャンネル ${r.channels.join(' ') || 'DMのみ'}${r.write ? '／保存も制限' : ''}`);
    });
    const removed = Object.keys(prev).filter(id => !(id in next));
    if (removed.length) Audit.log('アクセス制限の解除（表）', null, '表の編集', `${removed.length}件`, '反映', 'スプレッドシートから行が消されました');
    Store.setJson('ACL_SNAPSHOT', next);
  },

  /** 読めない行が新しくできたら、管理者にDMで知らせる（同じ内容は繰り返さない） */
  notifyProblems_(all) {
    const bad = all.problems;
    const sig = md5Hex_(JSON.stringify(bad.map(p => [p.row, p.msg])), 16);
    if (Store.get('ACL_PROBLEM_SIG') === sig) return;
    Store.set('ACL_PROBLEM_SIG', sig);
    if (!bad.length) return;
    const admins = String(Props.get('ADMIN_USER_IDS', '')).split(/[\s,]+/).filter(Boolean);
    const text = `⚠️ アクセス制限の表に確認が必要な行があります。\n` +
      bad.slice(0, 10).map(p => `• ${p.row}行目：${p.msg}${p.failsafe ? '（この行のフォルダは管理者だけが使える状態です）' : ''}`).join('\n') +
      (bad.length > 10 ? `\n…ほか ${bad.length - 10}件` : '') + `\n表：${this.url()}`;
    admins.forEach(a => { try { Slack.post(a, null, { text }); } catch (e) { console.warn(e); } });
  },
};

const ACL_HELP = [
  'DocBot アクセス制限の表の使い方',
  '',
  '・1行が1つの制限です。「案件」「置き場」「フォルダ」で場所を決め、「許可ユーザー」「許可グループ」で使える人を決めます。',
  '・フォルダを空欄にすると置き場全体が対象です。下のフォルダにも効きます。行が重なったら、いちばん深いフォルダの行を優先します。',
  '・許可ユーザー：SlackのメンバーID（プロフィールの「︙」→「メンバーIDをコピー」）かメールアドレス。複数ならカンマか改行で区切ります。',
  '・許可グループ：Slackのユーザーグループ（@dev-team など）。メンバーの増減はSlack側で行うだけで済みます。',
  '・使えるチャンネル：#チャンネル名 か チャンネルID。空欄なら、許可された人がBotとのDMで依頼したときだけ検索できます。',
  '・保存も制限：○ を入れると、そのフォルダへの保存も許可した人だけになります。',
  '・「状態」「案件ID」「置き場ID」はBotが記入します。⚠️ が出た行は、入力ミスで制限が外れないよう「管理者だけが使える」状態になっています。',
  '・案件が読めない行は、すべての案件の同じフォルダを管理者だけにします。フォルダも読めなければ、置き場全体を管理者だけにします。',
  '・変更は最大5分でBotに反映されます（Slackのホームタブから変えた場合はすぐ反映）。表での変更は監査ログに「表の編集」として残ります。',
  '・この表を編集できる人が、アクセス制限を変えられる人です。共有は管理者だけにしてください。',
  '・前の状態に戻したいときは「ファイル」→「変更履歴」から戻せます。',
];

/* ───────── 小物 ───────── */
/**
 * セルの値からSlackのIDを取り出す。prefixes は先頭の文字（ユーザー 'UW'、グループ 'S'、チャンネル 'CG'）
 * 例：「U0123ABCD」「花子 (U0123ABCD)」「#proj (C0123ABCD)」
 */
function pickSlackId_(t, prefixes) {
  const p = '[' + prefixes + '][A-Z0-9]';
  const m = t.match(new RegExp('\\b' + p + '{8,}\\b')) || t.match(new RegExp('^' + p + '+$')) || t.match(new RegExp('[(（](' + p + '+)[)）]\\s*$'));
  return m ? (m[1] || m[0]) : '';
}
function splitTokens_(v) {
  return String(v === null || v === undefined ? '' : v).split(/[\n,、，;；]+/).map(t => t.trim()).filter(Boolean);
}
function isTruthyCell_(v) { return v === true || /^(○|◯|〇|true|yes|y|はい|1|✓|✔|x)$/i.test(String(v || '').trim()); }

/** メールアドレス → SlackメンバーID（1日キャッシュ。users:read.email が必要） */
function slackUserByEmail_(email) {
  const cache = CacheService.getScriptCache();
  const key = 'uem_' + md5Hex_(email.toLowerCase(), 16);
  const hit = cache.get(key);
  if (hit !== null) return hit;
  let id = '';
  try { id = Slack.api('users.lookupByEmail', { email }).user.id; } catch (e) { console.warn('lookupByEmail', email, e.message); }
  cache.put(key, id, id ? 86400 : 600);
  return id;
}
function slackUserName_(uid) {
  const cache = CacheService.getScriptCache();
  const hit = cache.get('unm_' + uid);
  if (hit !== null) return hit;
  let n = '';
  try { const u = Slack.api('users.info', { user: uid }).user; n = (u.profile && (u.profile.display_name || u.profile.real_name)) || u.name || ''; } catch (e) { console.warn('users.info', uid, e.message); }
  cache.put('unm_' + uid, n, 86400);
  return n;
}
/** チャンネル名 → ID（10分キャッシュ。channels:read / groups:read が必要。非公開はBotが参加しているものだけ） */
function slackChannelsByName_() {
  if (slackChannelsByName_.memo) return slackChannelsByName_.memo;
  const cache = CacheService.getScriptCache();
  const hit = cache.get('ch_names');
  if (hit) return (slackChannelsByName_.memo = JSON.parse(hit));
  const map = {};
  try {
    let cursor = '';
    for (let i = 0; i < 5; i++) {
      const r = Slack.api('conversations.list', { types: 'public_channel,private_channel', exclude_archived: true, limit: 1000, cursor });
      (r.channels || []).forEach(c => { map[c.name] = c.id; });
      cursor = r.response_metadata && r.response_metadata.next_cursor;
      if (!cursor) break;
    }
    const json = JSON.stringify(map);
    if (json.length < 95000) cache.put('ch_names', json, 600);
  } catch (e) { console.warn('conversations.list', e.message); }
  return (slackChannelsByName_.memo = map);
}
function slackChannelName_(cid) {
  const map = slackChannelsByName_();
  const name = Object.keys(map).filter(n => map[n] === cid)[0];
  if (name) return name;
  try { return Slack.api('conversations.info', { channel: cid }).channel.name || ''; } catch (e) { return ''; }
}

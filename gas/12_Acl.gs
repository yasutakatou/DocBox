/**
 * 12_Acl.gs
 * フォルダごとのアクセス制限と監査ログ
 *
 * ルールの正本は Googleスプレッドシート「DocBot_アクセス制限」（14_AclSheet.gs）。管理者は表を直接編集でき、
 * Slackのホームタブからの変更も同じ表に書き込む。
 *   { id, row: 表の行, pid: 案件ID（'*'＝案件不明）, l: 置き場ID（'*'＝すべての置き場）, p: フォルダ（''＝置き場全体）,
 *     users:[Slackユーザー ID], groups:[{id: ユーザーグループ ID, handle}], channels:[チャンネルID], write: 真偽,
 *     failsafe: 読めない行のため管理者だけにしているか, problems:[表の状態欄に出す内容] }
 *
 * 決まりごと
 *  - ルールのないフォルダは全員が使える。ルールは下のフォルダにも効き、いちばん深いフォルダのルールを優先する
 *  - 許可するのは「ユーザー」か「Slackのユーザーグループ」のメンバー。グループのメンバー管理はSlack側だけで済む
 *  - 許可された人でも、制限付きフォルダを検索できるのは「BotとのDM」か「ルールで指定したチャンネル」の中だけ
 *    （結果はチャンネルの全員が読めるため。チャンネルの参加者管理がそのまま閲覧範囲の管理になる）
 *  - write=true のルールは、そのフォルダへの保存も許可された人だけにする
 *  - 制限付きフォルダの内容を使って作った文書は、同じ制限のかかったフォルダの中にしか保存できない
 *  - スクリプトプロパティ ADMIN_USER_IDS に入っている人は、すべてのルールを通過する
 */

const Acl = {
  /** 案件に効くルール（案件が読めない行は、すべての案件に効かせる） */
  rules(pid) { return AclStore.all().rules.filter(r => r.pid === pid || r.pid === '*'); },
  get(pid, ruleId) { return this.rules(pid).filter(r => r.id === ruleId)[0] || null; },
  /** Slackの画面からの追加・編集（表に書き込む） */
  upsert(project, rule, oldId) { return AclStore.upsert(project, rule, oldId); },
  remove(pid, ruleId) { return AclStore.removeWhere(r => r.id === ruleId); },
  removeLocation(pid, lid) { return AclStore.removeWhere(r => (r.pid === pid || r.rawPid === pid) && (r.l === lid || r.rawLid === lid)); },
  removeProject(pid) { return AclStore.removeWhere(r => r.pid === pid || r.rawPid === pid); },

  /** パスに効くルール（いちばん深いもの）。無ければ null */
  ruleFor(rules, lid, path) {
    let best = null;
    path = String(path || '');
    (rules || []).forEach(r => {
      if (r.l !== lid && r.l !== '*') return;
      if (r.p && !(path === r.p || path.indexOf(r.p + '/') === 0)) return;
      if (!best || r.p.length > best.p.length) best = r;
    });
    return best;
  },

  /** ルールの許可対象か（ユーザー or ユーザーグループのメンバー or 管理者） */
  isAllowedUser(rule, userId) {
    if (!rule || isExplicitAdmin_(userId)) return true;
    if ((rule.users || []).indexOf(userId) >= 0) return true;
    return (rule.groups || []).some(g => groupMembers_(g.id).indexOf(userId) >= 0);
  },
  /** この場所（チャンネル）で使ってよいか。BotとのDMは本人しか見ないので常に可 */
  isAllowedHere(rule, channel) {
    return !rule || /^D/.test(channel || '') || (rule.channels || []).indexOf(channel) >= 0;
  },

  /** 検索してよいか */
  canRead(rules, userId, channel, lid, path) {
    const rule = this.ruleFor(rules, lid, path);
    if (!rule) return { ok: true, rule: null };
    if (!this.isAllowedUser(rule, userId)) return { ok: false, rule, reason: '権限がありません' };
    if (!this.isAllowedHere(rule, channel)) return { ok: false, rule, reason: 'このチャンネルでは検索できません（BotとのDMか、指定されたチャンネルで依頼してください）' };
    return { ok: true, rule };
  },
  /** 保存してよいか */
  canWrite(rules, userId, lid, path) {
    const rule = this.ruleFor(rules, lid, path);
    return !rule || !rule.write || this.isAllowedUser(rule, userId);
  },

  /** 検索用の判定関数 (lid, path) => 真偽 */
  readPredicate(project, userId, channel) {
    const rules = this.rules(project.id);
    if (!rules.length) return () => true;
    return (lid, path) => this.canRead(rules, userId, channel, lid, path).ok;
  },

  /**
   * 保存先フォルダの候補を絞る
   *  - 書き込みが制限されたフォルダは、許可された人だけ
   *  - usedRuleIds（制限付きフォルダの内容を使った文書）があれば、それらのルールのフォルダの中だけ
   */
  filterWritable(project, folders, userId, usedRuleIds) {
    const rules = this.rules(project.id);
    const used = rules.filter(r => (usedRuleIds || []).indexOf(r.id) >= 0);
    return (folders || []).filter(f => {
      if (!this.canWrite(rules, userId, f.l, f.p)) return false;
      return used.every(r => f.l === r.l && (!r.p || f.p === r.p || f.p.indexOf(r.p + '/') === 0));
    }).map(f => (this.ruleFor(rules, f.l, f.p) ? Object.assign({}, f, { r: true }) : f)); // 制限付きには🔒を付ける
  },

  /** 画面に出すフォルダ一覧。見てはいけないものは外し、制限付きには r:true を付ける */
  visibleFolders(project, folders, userId, channel) {
    const rules = this.rules(project.id);
    if (!rules.length) return { folders: folders || [], hidden: 0 };
    const out = [];
    let hidden = 0;
    (folders || []).forEach(f => {
      const c = this.canRead(rules, userId, channel, f.l, f.p);
      if (!c.ok) { hidden++; return; }
      out.push(c.rule ? Object.assign({}, f, { r: true }) : f);
    });
    return { folders: out, hidden };
  },

  describe(project, rule) {
    const loc = rule.l === '*' ? null : findLocation_(project, rule.l);
    const where = rule.l === '*' ? 'すべての置き場' : loc ? Locations.short(loc) : '（削除された置き場）';
    return `${rule.pid === '*' ? '（案件不明）' : ''}${where} › ${rule.p || '（置き場全体）'}`;
  },
};

function isExplicitAdmin_(userId) {
  const list = String(Props.get('ADMIN_USER_IDS', '')).split(/[\s,]+/).filter(Boolean);
  return !!userId && list.indexOf(userId) >= 0;
}

/* ───────── Slackのユーザーグループ ───────── */
const GROUP_MEMO_ = {};

/** グループのメンバー（10分キャッシュ）。取得できなければ空（＝許可しない側に倒す） */
function groupMembers_(groupId) {
  if (GROUP_MEMO_[groupId]) return GROUP_MEMO_[groupId];
  const cache = CacheService.getScriptCache();
  const hit = cache.get('ug_' + groupId);
  if (hit) return (GROUP_MEMO_[groupId] = JSON.parse(hit));
  let users = [];
  try {
    users = Slack.api('usergroups.users.list', { usergroup: groupId, include_disabled: false }).users || [];
    cache.put('ug_' + groupId, JSON.stringify(users), 600);
  } catch (e) {
    console.warn('usergroups.users.list', groupId, e.message);
  }
  return (GROUP_MEMO_[groupId] = users);
}

/** ワークスペースのユーザーグループ一覧（10分キャッシュ）。使えない場合は {error} */
function listUserGroups_() {
  const cache = CacheService.getScriptCache();
  const hit = cache.get('ug_list');
  if (hit) return { groups: JSON.parse(hit) };
  try {
    const groups = (Slack.api('usergroups.list', { include_disabled: false }).usergroups || [])
      .filter(g => !g.date_delete)
      .map(g => ({ id: g.id, handle: g.handle, name: g.name }))
      .sort((a, b) => String(a.handle).localeCompare(String(b.handle)));
    cache.put('ug_list', JSON.stringify(groups), 600);
    return { groups };
  } catch (e) {
    const err = e.slackError || e.message;
    const msg = /paid_teams_only|plan/.test(err) ? 'Slackのユーザーグループは有料プランの機能です。ユーザーを個別に指定してください。'
      : /missing_scope/.test(err) ? 'Slackアプリに usergroups:read の権限がありません。マニフェストを更新して再インストールしてください。'
        : 'ユーザーグループを読み込めませんでした：' + err;
    return { groups: [], error: msg };
  }
}

/* ───────── 監査ログ（Googleスプレッドシート） ───────── */
const Audit = {
  sheet_() {
    const id = Props.get('AUDIT_SHEET_ID') || Store.get('AUDIT_SHEET_ID');
    if (id) {
      try { return SpreadsheetApp.openById(id).getSheets()[0]; } catch (e) { console.warn('audit sheet open', e.message); }
    }
    const ss = SpreadsheetApp.create('DocBot_監査ログ');
    try { DriveApp.getFileById(ss.getId()).moveTo(getRootFolder_()); } catch (e) { console.warn(e); }
    const sh = ss.getSheets()[0];
    sh.appendRow(['日時', 'Slackユーザー', '案件', '操作', '対象', '結果', '詳細']);
    sh.setFrozenRows(1);
    Store.set('AUDIT_SHEET_ID', ss.getId());
    return sh;
  },
  /** 記録に失敗しても本処理は止めない */
  log(action, project, userId, target, result, detail) {
    try {
      this.sheet_().appendRow([fmtDate_(new Date(), 'yyyy-MM-dd HH:mm:ss'), userId || '', project ? project.name : '', action, String(target || '').slice(0, 500), result || '', String(detail || '').slice(0, 500)]);
    } catch (e) { console.warn('audit log', e.message); }
  },
};

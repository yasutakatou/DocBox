/**
 * 05_Handlers.gs
 * Slackからの要求の受け口。Slackは3秒以内の応答を求めるため、重い処理（LLM・検索・書き込み）はキューに回す。
 * テンプレート選択画面は、テンプレート一覧とフォルダ一覧のキャッシュ（ウォッチドッグが温める）があれば即座に返す。
 */

function dedupe_(key) {
  const cache = CacheService.getScriptCache();
  if (cache.get(key)) return false;
  cache.put(key, '1', 1800);
  return true;
}

/* ───────── Events API ───────── */
function handleEvent_(body) {
  if (!verified_(body.token, body.team_id)) return text_('');
  if (!dedupe_('evt_' + body.event_id)) return text_(''); // Slackの再送を無視
  const ev = body.event || {};

  if (ev.type === 'app_home_opened') {
    if (ev.tab === 'home') publishHome_(ev.user);
    return text_('');
  }
  if (ev.bot_id || (ev.subtype && ev.subtype !== 'file_share')) return text_(''); // ファイル付きの投稿は受ける
  const isDm = ev.type === 'message' && ev.channel_type === 'im';
  if (ev.type !== 'app_mention' && !isDm) return text_('');

  const req = {
    text: String(ev.text || '').replace(/<@[A-Z0-9]+>/g, '').trim(), user: ev.user, channel: ev.channel, isDm,
    threadTs: isDm ? (ev.thread_ts || null) : (ev.thread_ts || ev.ts),
    zips: (ev.files || []).filter(f => /\.zip$/i.test(f.name || '') || f.filetype === 'zip'),
  };
  // ファイル付きの投稿はZIPのときだけ受ける（Bot自身のアップロードで動き出さないように）
  if (ev.subtype === 'file_share' && !req.zips.length) return text_('');
  if (ev.user && ev.user === botUserId_()) return text_('');
  try {
    onUserText_(req);
  } catch (err) {
    console.error(err && err.stack || err);
    try { Slack.post(req.channel, req.threadTs, { text: `⚠️ ${err.message}（DocBot 版：${APP.VERSION}）` }); } catch (e) { /* noop */ }
  }
  return text_('');
}

/** Bot自身のユーザーID（6時間キャッシュ） */
function botUserId_() {
  const cache = CacheService.getScriptCache();
  let id = cache.get('bot_user_id');
  if (!id) {
    try { id = Slack.api('auth.test', {}).user_id; cache.put('bot_user_id', id, 21600); } catch (e) { console.warn(e); return ''; }
  }
  return id;
}

function onUserText_(req) {
  const admin = isAdmin_(req.user);
  const text = req.text;
  if (req.zips && req.zips.length) {
    if (req.zips.length > 1) postTo_(req, { text: `ZIPが${req.zips.length}件ありました。最初の「${req.zips[0].name}」を振り分けます。ほかのZIPは1件ずつ送ってください。` });
    return startZip_(Object.assign({}, req, { zips: undefined }), req.zips[0]);
  }
  if (/(zip|ＺＩＰ|振り分け)/i.test(text) && text.length < 40) {
    return postTo_(req, { text: 'ZIPファイルを、`@DocBot` と書いたメッセージに添付して送ってください（DMなら添付するだけで振り分けます）。' });
  }
  if (!text || /^(help|ヘルプ|使い方|\?|？)$/i.test(text)) return Slack.post(req.channel, req.threadTs, SlackUI.help(admin));
  if (/^(menu|メニュー|設定|管理|案件(一覧)?|登録|削除)$/i.test(text)) {
    const msg = SlackUI.menuMessage(Registry.list(), admin);
    return req.isDm ? Slack.post(req.channel, null, msg) : Slack.ephemeral(req.channel, req.user, msg, req.threadTs);
  }
  if (/テンプレート(の)?(一覧|リスト)/.test(text) && text.length < 40) return showTemplateList_(req);
  return startRequest_(req);
}

function postTo_(req, msg) { return Slack.post(req.channel, req.threadTs || null, msg); }

/* ───────── スラッシュコマンド /docbot ───────── */
function handleCommand_(p) {
  if (!verified_(p.token, p.team_id)) return text_('');
  const text = String(p.text || '').trim();
  const admin = isAdmin_(p.user_id);
  const ephemeral = msg => json_(Object.assign({ response_type: 'ephemeral' }, msg));
  if (!text || /^(menu|メニュー|設定|管理)$/i.test(text)) return ephemeral(SlackUI.menuMessage(Registry.list(), admin));
  if (/^(help|ヘルプ|使い方)$/i.test(text)) return ephemeral(SlackUI.help(admin));

  const req = { text, user: p.user_id, channel: p.channel_id, threadTs: null, isDm: /^D/.test(p.channel_id) };
  try {
    if (/テンプレート(の)?(一覧|リスト)/.test(text) && text.length < 40) showTemplateList_(req);
    else startRequest_(req);
  } catch (err) {
    if (/not_in_channel|channel_not_found/.test(err.slackError || '')) {
      return ephemeral({ text: 'このチャンネルにDocBotを招待してから、もう一度実行してください（`/invite @DocBot`）。' });
    }
    return ephemeral({ text: `⚠️ ${err.message}（DocBot 版：${APP.VERSION}）` });
  }
  return text_('');
}

/* ───────── 依頼の受付 ───────── */
function startRequest_(req) {
  if (!Registry.list().length) return postTo_(req, SlackUI.noProject(isAdmin_(req.user)));
  const cands = resolveProjects_(req.text, req.channel);
  if (cands.length === 1) return beginJob_(cands[0], req, null);
  const key = uid_('r');
  CacheService.getScriptCache().put('req_' + key, JSON.stringify(req), 21600);
  return postTo_(req, SlackUI.projectPick(cands, key));
}

/**
 * ジョブを作り、テンプレート選択画面を出す。一覧のキャッシュが無ければワーカーで作ってから出す。
 * @param replaceTs 既存メッセージ（案件の確認など）を選択画面に置き換える場合のts
 */
function beginJob_(project, req, replaceTs) {
  const base = {
    kind: 'doc', request: req.text, user: req.user, channel: req.channel,
    threadTs: req.threadTs || null, flat: !!req.isDm && !req.threadTs, log: [], step: 'clarify',
  };
  const msg = SlackUI.progress(base, '⏳ 依頼の内容を確認しています…（選択肢を出します）');
  const posted = replaceTs ? (Slack.update(req.channel, replaceTs, msg), { ts: replaceTs }) : postTo_(req, msg);
  const job = Jobs.create(project, Object.assign(base, { statusTs: posted.ts }));
  Queue.enqueue({ p: project.id, j: job.id });
  return job;
}

/** 選択画面に出すテンプレート（ジョブに控えておき、画面を描き直すときに使う） */
function tplItemsOf_(index) {
  return ((index && index.templates && index.templates.items) || []).slice(0, APP.MAX_SELECT_OPTIONS).map(t => ({ id: t.id, name: t.name, label: t.label }));
}

function showTemplateList_(req) {
  const projects = resolveProjects_(req.text, req.channel).slice(0, 3);
  const send = msg => (req.isDm ? Slack.post(req.channel, null, msg) : Slack.ephemeral(req.channel, req.user, msg, req.threadTs));
  if (!projects.length) return send(SlackUI.noProject(isAdmin_(req.user)));
  projects.forEach(p => {
    let index = ProjectIndex.cached(p);
    try { if (!index) index = ProjectIndex.refresh(p); } catch (e) { return send({ text: `⚠️ ${p.name}: ${e.message}` }); }
    send(SlackUI.templateList(p, index, isAdmin_(req.user)));
  });
}

/* ───────── ボタン・モーダル ───────── */
function handleInteraction_(payload) {
  if (!verified_(payload.token, payload.team && payload.team.id)) return text_('');
  try {
    if (payload.type === 'block_actions') return onBlockAction_(payload) || text_('');
    if (payload.type === 'view_submission') return onViewSubmission_(payload) || text_('');
  } catch (err) {
    console.error(err && err.stack || err);
    if (payload.type === 'view_submission') {
      const first = (payload.view.blocks || []).filter(b => b.type === 'input')[0];
      return first ? json_({ response_action: 'errors', errors: { [first.block_id]: String(err.message).slice(0, 200) } }) : text_('');
    }
    tell_(payload, `⚠️ ${err.message}（DocBot 版：${APP.VERSION}）`);
  }
  return text_('');
}

/** 押した本人にだけ伝える（ホームタブからならDM） */
function tell_(payload, text) {
  if (payload.response_url) return Slack.respond(payload.response_url, { response_type: 'ephemeral', replace_original: false, text });
  try { Slack.post(payload.user.id, null, { text }); } catch (e) { console.warn(e); }
}

/** 押されたのがメニューのメッセージか（メニューなら操作後に最新の内容へ置き換える） */
function isMenuMessage_(payload) {
  if (payload.view && payload.view.type === 'home') return false;
  if (payload.message) return payload.message.text === 'DocBot メニュー';
  return !!(payload.container && payload.container.is_ephemeral);
}

function refreshMenus_(userId, responseUrl) {
  publishHome_(userId);
  if (responseUrl) Slack.respond(responseUrl, Object.assign({ replace_original: true }, SlackUI.menuMessage(Registry.list(), isAdmin_(userId))));
}

function onBlockAction_(payload) {
  const action = (payload.actions || [])[0];
  if (!action) return;
  const id = action.action_id.replace(/_\d+$/, ''); // 同じブロック内のボタンは intent_0, intent_1 … と番号付き
  const user = payload.user.id;
  let v = {};
  try { v = JSON.parse(action.value || (action.selected_option && action.selected_option.value) || '{}'); } catch (e) { /* noop */ }

  if (id === 'scope' || id === 'acl_sheet') return; // 選択状態はボタンを押したときにまとめて読む／表を開くリンク
  if (id === 'menu_open') {
    return Slack.respond(payload.response_url, Object.assign({ response_type: 'ephemeral', replace_original: false }, SlackUI.menuMessage(Registry.list(), isAdmin_(user))));
  }
  if (id === 'menu_refresh') return refreshMenus_(user, isMenuMessage_(payload) ? payload.response_url : null);
  if (['proj_new', 'proj_edit', 'proj_delete', 'src_add', 'tpl_set', 'loc_menu', 'loc_menu_seed', 'acl_add', 'acl_menu'].indexOf(id) >= 0) return onManage_(payload, id, v, user);
  if (id === 'proj_pick' || id === 'proj_pick_menu') return onProjectPick_(payload, v);

  // モーダルを開くボタンは、先に「読み込んでいます…」で開く（trigger_id は3秒で使えなくなるため、重い読み込みより先に）
  const MODAL_TITLES = { scope_open: '検索の設定', tpl_save: 'テンプレートの保存先', place_open: '保存先を選ぶ', zip_open: 'ZIPの配置先' };
  if (MODAL_TITLES[id]) payload._viewId = Slack.openView(payload.trigger_id, SlackUI.loadingModal(MODAL_TITLES[id])).view.id;
  const say = text => (payload._viewId ? showModal_(payload, SlackUI.noticeModal('お知らせ', text)) : tell_(payload, text));
  const project = Registry.get(v.p);
  if (!project) return say('案件が見つかりません（削除された可能性があります）。');
  const job = v.j && Jobs.load(project, v.j);
  if (!job) return say('この依頼の情報が見つかりません。もう一度依頼してください。');
  return onJobAction_(payload, project, job, id, v);
}

/* ───────── 案件・置き場の管理 ───────── */
function onManage_(payload, id, v, user) {
  const isList = (id === 'loc_menu' || id === 'loc_menu_seed') && v.a === 'list';
  if (!isList && !isAdmin_(user)) return tell_(payload, '案件の登録・変更は管理者だけができます。');
  const channel = (payload.channel && payload.channel.id) || (payload.container && payload.container.channel_id) || null;
  const meta = { p: v.p, ch: channel, ru: isMenuMessage_(payload) ? payload.response_url : null };
  const menuRu = meta.ru;

  if (id === 'proj_new') return Slack.openView(payload.trigger_id, SlackUI.projectModal(meta, null));
  const project = Registry.get(v.p);
  if (!project) return tell_(payload, '案件が見つかりません（削除された可能性があります）。');

  switch (id) {
    case 'proj_edit': return Slack.openView(payload.trigger_id, SlackUI.projectModal(meta, project));
    case 'src_add': return Slack.openView(payload.trigger_id, SlackUI.locationModal(meta, project, 'source'));
    case 'tpl_set': return Slack.openView(payload.trigger_id, SlackUI.locationModal(meta, project, 'template'));
    case 'proj_delete':
      removeProject_(project);
      return refreshMenus_(user, menuRu);
    case 'acl_add':
      return openAclModal_(payload, meta, project, null);
    case 'acl_menu': {
      const rule = Acl.get(project.id, v.r);
      if (!rule) return tell_(payload, 'このアクセス制限は見つかりません（削除された可能性があります）。');
      if (v.a === 'edit') return openAclModal_(payload, Object.assign({ r: rule.id }, meta), project, rule);
      Acl.remove(project.id, rule.id);
      Audit.log('アクセス制限の解除', project, user, Acl.describe(project, rule), '成功', '');
      return refreshMenus_(user, menuRu);
    }
  }

  // 置き場ごとのメニュー
  const loc = findLocation_(project, v.l);
  if (!loc) return tell_(payload, '置き場が見つかりません（削除された可能性があります）。');
  switch (v.a) {
    case 'check':
      Registry.update(project.id, p => { const l = findLocation_(p, loc.id); if (l) { l.status = 'pending'; delete l.detail; } });
      Queue.enqueue({ task: 'check', p: project.id, l: loc.id, u: user, ch: channel });
      return refreshMenus_(user, menuRu);
    case 'remove':
      Acl.removeLocation(project.id, loc.id); // 置き場の名前が引けるうちに、表の行を消す
      Registry.update(project.id, p => {
        p.sources = (p.sources || []).filter(l => l.id !== loc.id);
        if (p.templateStore && p.templateStore.id === loc.id) p.templateStore = null;
        if (p.outputSourceId === loc.id) p.outputSourceId = p.sources[0] ? p.sources[0].id : null;
        if (p.lastDir) delete p.lastDir[loc.id];
      });
      Registry.setSecret(project.id, loc.id, null);
      ProjectIndex.invalidate(project.id);
      return refreshMenus_(user, menuRu);
    case 'seed':
      Queue.enqueue({ task: 'seed', p: project.id, l: loc.id, u: user, ch: channel });
      return tell_(payload, '⏳ サンプルテンプレートを書き込んでいます。終わったらお知らせします。');
    case 'list': {
      let index = ProjectIndex.cached(project);
      if (!index) index = ProjectIndex.refresh(project);
      const msg = SlackUI.templateList(project, index, isAdmin_(user));
      if (payload.response_url) return Slack.respond(payload.response_url, Object.assign({ response_type: 'ephemeral', replace_original: false }, msg));
      return Slack.post(user, null, msg);
    }
  }
}

function removeProject_(project) {
  Queue.removeProject(project.id);
  if (project.drive && project.drive.rootId) {
    try { const f = DriveApp.getFolderById(project.drive.rootId); f.setName('[削除済] ' + f.getName()); } catch (e) { console.warn(e); }
  }
  ProjectIndex.invalidate(project.id);
  Acl.removeProject(project.id);
  Registry.remove(project.id);
}

/** アクセス制限のモーダル：先に「読み込み中」で開き、フォルダとユーザーグループを読んでから差し替える（3秒制限対策） */
function openAclModal_(payload, meta, project, rule) {
  const opened = Slack.openView(payload.trigger_id, SlackUI.loadingModal(rule ? 'アクセス制限の編集' : 'アクセス制限を追加'));
  const idx = ProjectIndex.cached(project) || ProjectIndex.refresh(project);
  const folders = ProjectIndex.folderList(project, idx, 'sources');
  Slack.api('views.update', { view_id: opened.view.id, view: SlackUI.aclModal(meta, project, folders, listUserGroups_(), rule) });
}

function onProjectPick_(payload, v) {
  const raw = CacheService.getScriptCache().get('req_' + v.r);
  if (!raw) return tell_(payload, '時間が経ったため依頼が見つかりません。もう一度依頼してください。');
  const project = Registry.get(v.p);
  if (!project) return tell_(payload, '案件が見つかりません。');
  const req = JSON.parse(raw);
  // 「どの案件ですか？」は消して、選択画面を新しく出す（本人だけに見えるメッセージでも動くように）
  Slack.respond(payload.response_url, { delete_original: true });
  if (req.zip) return beginZipJob_(project, req, null);
  beginJob_(project, req, null);
}

/* ───────── 依頼ごとの操作 ───────── */
/** 「読み込んでいます…」で開いたモーダルを差し替える */
function showModal_(payload, view) { return Slack.api('views.update', { view_id: payload._viewId, view }); }

function onJobAction_(payload, project, job, id, v) {
  const user = payload.user.id;
  const msgTs = payload.container && payload.container.message_ts;
  const blocks = payload.message && payload.message.blocks;
  const say = text => (payload._viewId ? showModal_(payload, SlackUI.noticeModal('お知らせ', text)) : tell_(payload, text));
  const already = () => say('この操作はすでに処理済みです。');
  const meta = { p: project.id, j: job.id, ts: msgTs, ch: job.channel };

  switch (id) {
    case 'tpl_choose': { // テンプレートを変える（キャッシュに置き、画面の更新はワーカーで）
      if (job.step !== 'await_intent') return already();
      CacheService.getScriptCache().put('tplchoice_' + job.id, JSON.stringify({ t: v.t || '', by: user }), 21600);
      Queue.enqueue({ act: 'sel_ui', p: project.id, j: job.id, u: user, ts: msgTs, ch: job.channel });
      return;
    }
    case 'intent': { // 「どのような内容を希望しますか？」の選択肢
      if (job.step !== 'await_intent') return already();
      const opt = (job.options || [])[Number(v.n)];
      if (!opt) return already();
      applySelectionSettings_(project, job); // テンプレート・検索の設定（画面の更新が済む前に押されても反映する）
      job.intent = opt;
      job.mode = job.templateId ? 'template' : 'web';
      job.useWeb = !!job.useWebPref;
      job.scope = job.scope || [];
      // 選んだフォルダを、押した人がこのチャンネルで検索してよいか
      const rules = Acl.rules(project.id);
      const denied = job.scope.map(s => ({ s, c: Acl.canRead(rules, user, job.channel, s.l, s.p) })).filter(x => !x.c.ok);
      if (denied.length) {
        Audit.log('制限付きフォルダの検索', project, user, denied.map(x => Acl.describe(project, x.c.rule)).join('、'), '拒否', `チャンネル ${job.channel}`);
        return tell_(payload, `🔒 「${denied.map(x => x.s.p || '（置き場全体）').join('」「')}」は検索できません：${denied[0].c.reason}`);
      }
      job.scopeLabel = scopeLabel_(project, job.scope);
      job.selectedBy = user;
      job.statusTs = msgTs;
      if (!job.threadTs && !job.flat) job.threadTs = msgTs;
      job.step = 'plan';
      job.log = [`✅ 「${opt.label}」を選択（<@${user}>）　テンプレート：${job.templateName || 'なし'}　検索範囲：${job.scopeLabel}`];
      Jobs.save(job);
      Slack.update(job.channel, msgTs, SlackUI.progress(job, '⏳ 資料を集めています…（1分ほどで始まります）'));
      Queue.enqueue({ p: project.id, j: job.id });
      return;
    }
    case 'doc_yes': // 要約のあと「ドキュメントを生成する」
      if (job.step !== 'await_doc') return already();
      job.step = job.mode === 'web' ? 'research_template' : 'outline';
      job.docBy = user;
      Jobs.save(job);
      Slack.update(job.channel, msgTs, SlackUI.resolved(blocks, `⏳ <@${user}> さんの指示で、ドキュメントを作ります…${job.mode === 'web' ? '（先にWebの公開事例から構成案を作ります）' : ''}`));
      Queue.enqueue({ p: project.id, j: job.id });
      return;
    case 'doc_no':
      if (job.step !== 'await_doc') return already();
      job.step = 'done';
      job.outcome = 'summary_only';
      Jobs.save(job);
      return Slack.update(job.channel, msgTs, SlackUI.resolved(blocks, `要約だけで終わりました（<@${user}>）。`));
    case 'scope_open':
      if (job.step !== 'await_intent') return already();
      applyScopeSettings_(project, job);
      return showModal_(payload, SlackUI.scopeModal(meta, project, job));
    case 'job_cancel':
      if (['await_intent', 'await_doc', 'await_template_ok', 'await_zip'].indexOf(job.step) < 0) return already();
      if (job.kind === 'zip') zipCleanup_(job);
      job.step = 'cancelled';
      Jobs.save(job);
      return Slack.update(job.channel, msgTs, SlackUI.resolved(blocks, `取り消しました（<@${user}>）`));

    case 'tpl_save': // 保存先フォルダを選ぶモーダル
      if (job.step !== 'await_template_ok') return already();
      return showModal_(payload, SlackUI.saveModal('template', meta, project, job));
    case 'tpl_ok': // テンプレートに追加せずに作成
      if (job.step !== 'await_template_ok') return already();
      job.step = 'outline';
      Jobs.save(job);
      Slack.update(job.channel, msgTs, SlackUI.resolved(blocks, `<@${user}> さんの指示で、テンプレートには追加せずに作成します。`));
      Queue.enqueue({ p: project.id, j: job.id });
      return;

    case 'place_open':
      if (job.step !== 'await_approval') return already();
      {
        const folders = Acl.filterWritable(project, job.folders, user, job.usedRules);
        if (!folders.length) return say(job.usedRules && job.usedRules.length
          ? '🔒 アクセス制限のあるフォルダの内容を使ったため、保存できるのは同じ制限のフォルダの中だけですが、あなたが保存できるフォルダがありません。'
          : '🔒 あなたが保存できるフォルダがありません。');
        return showModal_(payload, SlackUI.saveModal('place', meta, project, Object.assign({}, job, { folders })));
      }
    case 'zip_open': {
      if (job.step !== 'await_zip') return already();
      const folders = Acl.filterWritable(project, job.folders, user, []);
      if (!folders.length) return say('🔒 あなたが配置できるフォルダがありません。');
      return showModal_(payload, SlackUI.zipModal(meta, project, job, folders));
    }
    case 'place_ng':
      if (job.step !== 'await_approval') return already();
      job.step = 'done';
      job.outcome = 'rejected';
      Jobs.save(job);
      return Slack.update(job.channel, msgTs, SlackUI.resolved(blocks, `ソース置き場には追加しませんでした（<@${user}>）。生成物は添付ファイルとして残っています。`));
  }
}

function scopeLabel_(project, scope) {
  if (!scope || !scope.length) return 'すべて';
  return scope.map(s => {
    const l = findLocation_(project, s.l);
    return (l ? l.label : '?') + (s.p ? '/' + s.p : '（全体）');
  }).join('、').slice(0, 200);
}

/* ───────── モーダルの送信 ───────── */
/*
 * ───────── モーダルの送信 ─────────
 * Slackは3秒以内の応答を求める（超えると「Slack になかなか接続できません」と出る）。
 * そこで送信時は入力の確認だけをして、すぐに「受け付けました」の画面に切り替える。
 * Driveやスプレッドシートの読み書き、メッセージの更新などの重い処理は、キュー経由でワーカーが行う（runAction_）。
 */
function onViewSubmission_(payload) {
  const view = payload.view;
  const meta = JSON.parse(view.private_metadata || '{}');
  const user = payload.user.id;
  const vals = view.state.values;
  const val = b => { const x = vals[b] && vals[b].v; return x ? String(x.value || (x.selected_option && x.selected_option.value) || '').trim() : ''; };
  const errors = {};
  const fail = () => json_({ response_action: 'errors', errors });
  const cb = view.callback_id;

  if (cb === 'save_place' || cb === 'save_template') return onSaveSubmit_(cb, meta, val, errors, fail, user);
  if (cb === 'save_zip') return onZipSubmit_(meta, vals, val, errors, fail, user);
  if (cb === 'scope_save') return onScopeSubmit_(meta, vals, errors, fail, user);

  if (!isAdmin_(user)) { errors[(view.blocks.filter(b => b.type === 'input')[0] || {}).block_id] = '管理者だけが変更できます。'; return fail(); }
  const convs = b => (vals[b] && vals[b].v && vals[b].v.selected_conversations) || [];
  const tasks = [];
  /** URL欄と認証欄から置き場を作る。エラーは該当欄に出す */
  const buildLoc = (urlBlock, authBlock, labelBlock) => {
    if (!val(urlBlock)) { if (val(authBlock)) errors[urlBlock] = 'トークンを使う場合はURLも入力してください。'; return null; }
    try { return Locations.build(val(urlBlock), val(authBlock), labelBlock ? val(labelBlock) : ''); } catch (e) { errors[e.field === 'auth' ? authBlock : urlBlock] = e.message; return null; }
  };
  let notice = '保存しました。ホームタブの表示は少しあとで更新されます。';

  if (cb === 'proj_new') {
    const name = val('name');
    if (!name) errors.name = '案件名を入力してください。';
    else if (Registry.list().some(p => p.name === name)) errors.name = '同じ名前の案件があります。';
    const src = buildLoc('src_url', 'src_auth');
    const tpl = buildLoc('tpl_url', 'tpl_auth');
    if (Object.keys(errors).length) return fail();
    const project = Registry.create({
      name, channels: convs('channels'), createdBy: user,
      sources: src ? [src.loc] : [], templateStore: tpl ? tpl.loc : null, outputSourceId: src ? src.loc.id : null,
    });
    if (src) Registry.setSecret(project.id, src.loc.id, src.secret);
    if (tpl) Registry.setSecret(project.id, tpl.loc.id, tpl.secret);
    tasks.push({ task: 'init', p: project.id, u: user, ch: meta.ch });
    if (src) tasks.push({ task: 'check', p: project.id, l: src.loc.id, u: user, ch: meta.ch });
    if (tpl) tasks.push({ task: 'check', p: project.id, l: tpl.loc.id, u: user, ch: meta.ch });
    notice = `案件「${name}」を登録しました。` + (src || tpl ? '置き場への接続を確かめて、結果をお知らせします（1分ほど）。' : '');
  } else if (cb === 'proj_edit') {
    const name = val('name');
    if (!name) errors.name = '案件名を入力してください。';
    else if (Registry.list().some(p => p.name === name && p.id !== meta.p)) errors.name = '同じ名前の案件があります。';
    if (Object.keys(errors).length) return fail();
    Registry.update(meta.p, p => {
      p.name = name;
      p.channels = convs('channels');
      if (val('out_src')) p.outputSourceId = val('out_src');
    });
  } else if (cb === 'acl_save') {
    const f = parseFolderVal_(val('folder'));
    const users = (vals.users && vals.users.v && vals.users.v.selected_users) || [];
    const groups = ((vals.groups && vals.groups.v && vals.groups.v.selected_options) || [])
      .map(o => ({ id: o.value, handle: String(o.text.text).replace(/^@/, '').replace(/（.*$/, '') }));
    const write = ((vals.opts && vals.opts.v && vals.opts.v.selected_options) || []).some(o => o.value === 'write');
    if (!f) errors.folder = 'フォルダを選んでください。';
    if (!users.length && !groups.length) errors.users = '許可するユーザーか、ユーザーグループを1つ以上選んでください。';
    if (Object.keys(errors).length) return fail();
    // 表への書き込み・重複の確認・監査ログはワーカーで行う
    tasks.push({ act: 'acl', id: uid_('a'), p: meta.p, u: user, ch: meta.ch, ru: meta.ru, d: { rule: { l: f.l, p: f.p, users, groups, channels: convs('channels'), write }, oldId: meta.r || '' } });
    Queue.enqueueMany(tasks);
    return ack_('受け付けました', 'アクセス制限を表に書き込みます。終わったらお知らせします（1分ほど）。\n同じフォルダにすでに制限がある場合は、書き込まずにお知らせします。');
  } else if (cb === 'loc_save') {
    const built = buildLoc('url', 'auth', 'label');
    if (!built) { if (!errors.url && !errors.auth) errors.url = 'URLを入力してください。'; return fail(); }
    let old = null;
    Registry.update(meta.p, p => {
      if (meta.role === 'template') { old = p.templateStore; p.templateStore = built.loc; } else {
        p.sources = (p.sources || []).concat([built.loc]);
        if (!p.outputSourceId) p.outputSourceId = built.loc.id;
      }
    });
    if (old) Registry.setSecret(meta.p, old.id, null);
    Registry.setSecret(meta.p, built.loc.id, built.secret);
    ProjectIndex.invalidate(meta.p);
    tasks.push({ task: 'check', p: meta.p, l: built.loc.id, u: user, ch: meta.ch });
    notice = '置き場を登録しました。接続を確かめて、結果をお知らせします（1分ほど）。';
  }

  tasks.push({ task: 'refresh', id: uid_('t'), u: user, ru: meta.ru }); // ホームタブとメニューの更新もワーカーで
  Queue.enqueueMany(tasks);
  return ack_('受け付けました', notice);
}

/** モーダルを「受け付けました」の画面に切り替える（すぐに応答できる） */
function ack_(title, text) {
  return json_({ response_action: 'update', view: SlackUI.noticeModal(title, text) });
}

/** 保存先フォルダのモーダル（生成物 / テンプレート）：入力だけ確かめて、ワーカーへ */
function onSaveSubmit_(cb, meta, val, errors, fail, user) {
  const tpl = cb === 'save_template';
  if (!val('folder')) errors.folder = '保存先フォルダを選んでください。';
  let newDir = '';
  try { newDir = normalizeNewDir_(val('newdir')); } catch (e) { errors.newdir = e.message; }
  const name = val('fname');
  if (!name) errors.fname = tpl ? 'テンプレート名を入力してください。' : 'ファイル名を入力してください。';
  if (Object.keys(errors).length) return fail();
  Queue.enqueue({ act: tpl ? 'save_template' : 'save_place', p: meta.p, j: meta.j, u: user, ts: meta.ts, ch: meta.ch, d: { folder: val('folder'), newDir, name } });
  return ack_('受け付けました', tpl
    ? 'テンプレートを追加してから、文書を作ります。進み具合はスレッドのメッセージに表示されます（1分ほどで始まります）。'
    : 'ソース置き場に追加します。終わると、スレッドのメッセージが「追加しました」に変わります（1分ほど）。');
}

/** ZIPの配置先モーダル：入力だけ確かめて、ワーカーへ */
function onZipSubmit_(meta, vals, val, errors, fail, user) {
  if (!val('folder')) errors.folder = '配置先フォルダを選んでください。';
  let newDir = '';
  try { newDir = normalizeNewDir_(val('newdir')); } catch (e) { errors.newdir = e.message; }
  if (Object.keys(errors).length) return fail();
  const overrides = {};
  Object.keys(vals).filter(k => /^u_\d+$/.test(k)).forEach(k => {
    const sel = vals[k].v && vals[k].v.selected_option;
    if (sel && sel.value !== '-') overrides[k.slice(2)] = sel.value;
  });
  Queue.enqueue({ act: 'save_zip', p: meta.p, j: meta.j, u: user, ts: meta.ts, ch: meta.ch, d: { folder: val('folder'), newDir, policy: val('policy') || 'rename', overrides } });
  return ack_('受け付けました', 'ZIPのファイルを配置します。終わると、振り分け案のメッセージが「配置しました」に変わります（ファイル数によって1〜数分）。');
}

/** 検索の設定のモーダル：設定はキャッシュに置き（テンプレートのボタンがすぐ使う）、画面の更新はワーカーへ */
function onScopeSubmit_(meta, vals, errors, fail, user) {
  const project = Registry.get(meta.p);
  const raw = ((vals.scope && vals.scope.v && vals.scope.v.selected_options) || []).map(o => o.value);
  const web = ((vals.web && vals.web.v && vals.web.v.selected_options) || []).some(o => o.value === 'web');
  const scope = raw.map(v => parseFolderVal_(v)).filter(Boolean);
  if (project && scope.length) {
    const rules = Acl.rules(project.id);
    const denied = scope.map(s => ({ s, c: Acl.canRead(rules, user, meta.ch, s.l, s.p) })).filter(x => !x.c.ok);
    if (denied.length) {
      errors.scope = `🔒 「${denied.map(x => x.s.p || '（置き場全体）').join('」「')}」は選べません：${denied[0].c.reason}`;
      Queue.enqueue({ act: 'audit', id: uid_('a'), p: meta.p, u: user, d: { action: '制限付きフォルダの検索', target: denied.map(x => x.s.p || '（置き場全体）').join('、'), result: '拒否', detail: `チャンネル ${meta.ch}（検索の設定）` } });
      return fail();
    }
  }
  CacheService.getScriptCache().put('scope_' + meta.j, JSON.stringify({ raw, web, by: user }), 21600);
  Queue.enqueue({ act: 'sel_ui', p: meta.p, j: meta.j, u: user, ts: meta.ts, ch: meta.ch });
  const label = project ? scopeLabel_(project, scope) : 'すべて';
  return ack_('検索の設定を決めました', `検索するフォルダ：${label}\nWebの公開事例：${web ? '参考にする' : '参考にしない'}\n\n選択画面の表示は少しあとで更新されます。すぐに選択肢のボタンを押しても、この設定で進めます。`);
}

/** 検索の設定（キャッシュ）をジョブに取り込む */
function applyScopeSettings_(project, job) {
  const raw = CacheService.getScriptCache().get('scope_' + job.id);
  if (!raw) return;
  const o = JSON.parse(raw);
  job.scope = (o.raw || []).map(v => parseFolderVal_(v, job.folders)).filter(Boolean);
  job.scopeLabel = scopeLabel_(project, job.scope);
  job.useWebPref = !!o.web;
}

/* ───────── ワーカーが行う、モーダル送信の続き ───────── */
/** @return {{p, j}|null} 続けて進めるジョブ */
function runAction_(item) {
  const project = Registry.get(item.p);
  if (!project) return null;
  const user = item.u;
  const tellUser = text => { try { notify_(user, item.ch, { text }); } catch (e) { console.warn(e); } };

  if (item.act === 'audit') { Audit.log(item.d.action, project, user, item.d.target, item.d.result, item.d.detail); return null; }
  if (item.act === 'acl') return actAcl_(project, item, tellUser);

  const job = Jobs.load(project, item.j);
  if (!job) { tellUser('この依頼の情報が見つかりません。もう一度依頼してください。'); return null; }
  switch (item.act) {
    case 'sel_ui': // 選択画面（テンプレート・検索の設定）の表示の更新
      if (job.step !== 'await_intent') return null;
      applySelectionSettings_(project, job);
      Jobs.save(job);
      try { Slack.update(job.channel, item.ts, SlackUI.intentSelection(project, job)); } catch (e) { console.warn(e); }
      return null;
    case 'save_place': case 'save_template': return actSave_(project, job, item, tellUser);
    case 'save_zip': return actZip_(project, job, item, tellUser);
  }
  return null;
}

function actSave_(project, job, item, tellUser) {
  const tpl = item.act === 'save_template';
  const d = item.d;
  if (job.step !== (tpl ? 'await_template_ok' : 'await_approval')) { tellUser('この操作はすでに処理済みです。'); return null; }
  const folder = parseFolderVal_(d.folder, tpl ? job.tplFolders : job.folders);
  const loc = folder && findLocation_(project, folder.l);
  if (!loc) { tellUser('保存先の置き場が見つかりません（削除された可能性があります）。もう一度保存先を選んでください。'); return null; }
  const dir = joinPath_(folder.p, d.newDir);
  if (!tpl && !Acl.filterWritable(project, [{ l: folder.l, p: dir }], item.u, job.usedRules).length) {
    tellUser(`🔒 「${dir || '（いちばん上の階層）'}」には保存できません。別のフォルダを選んでください。`);
    return null;
  }
  const fileName = normalizeFileName_(tpl ? safeFileName_(d.name) : d.name, 'document');
  const path = joinPath_(dir, fileName);
  const where = `${Locations.short(loc)} › ${path}`;
  if (tpl) {
    if ((job.tplPaths || []).indexOf(path) >= 0) { tellUser(`同じ名前のテンプレート（${path}）がすでにあります。別の名前で、もう一度「保存先を選んでテンプレートに追加」を押してください。`); return null; }
    job.newTemplate.name = d.name;
    job.tplTarget = { l: loc.id, path };
    job.step = 'save_template';
    job.approvedTemplateBy = item.u;
  } else {
    job.target = { l: loc.id, path, dir };
    job.step = 'place';
    job.approvedBy = item.u;
  }
  Jobs.save(job);
  Registry.update(project.id, p => { p.lastDir = p.lastDir || {}; p.lastDir[(tpl ? 'tpl_' : '') + loc.id] = dir; });
  const line = tpl
    ? `⏳ <@${item.u}> さんの承認で、テンプレートを \`${esc_(where)}\` に追加してから作成します…`
    : `⏳ <@${item.u}> さんの承認で、\`${esc_(where)}\` に追加しています…`;
  try { Slack.update(job.channel, item.ts, SlackUI.resolved(tpl ? job.proposalBlocks : job.resultBlocks, line)); } catch (e) { console.warn(e); }
  return { p: project.id, j: job.id };
}

function actZip_(project, job, item, tellUser) {
  const d = item.d;
  if (job.step !== 'await_zip') { tellUser('この操作はすでに処理済みです。'); return null; }
  const folder = parseFolderVal_(d.folder, job.folders);
  const loc = folder && findLocation_(project, folder.l);
  if (!loc) { tellUser('配置先の置き場が見つかりません。もう一度「配置先を選んで配置する」を押してください。'); return null; }
  const base = joinPath_(folder.p, d.newDir);
  if (!Acl.filterWritable(project, [{ l: folder.l, p: base }], item.u, []).length) { tellUser(`🔒 「${base || '（いちばん上の階層）'}」には配置できません。別のフォルダを選んでください。`); return null; }
  job.zip.items.forEach(x => {
    const v = (d.overrides || {})[String(x.i)];
    if (x.dest !== null || !v) return;
    x.dest = joinPath_(v === '/' ? '' : v, basename_(x.path));
    x.reason = `要確認 → <@${item.u}> さんが指定`;
  });
  job.zip.target = { l: folder.l, base };
  job.zip.policy = d.policy || 'rename';
  job.zipApprovedBy = item.u;
  job.step = 'zip_place';
  Jobs.save(job);
  const n = job.zip.items.filter(x => x.dest !== null).length;
  try { Slack.update(job.channel, item.ts, SlackUI.resolved(job.zipPlanBlocks, `⏳ <@${item.u}> さんの承認で、\`${esc_(Locations.short(loc))} › ${esc_(base || '（いちばん上の階層）')}\` に ${n}件を配置しています…`)); } catch (e) { console.warn(e); }
  return { p: project.id, j: job.id };
}

function actAcl_(project, item, tellUser) {
  const rule = item.d.rule;
  if (!findLocation_(project, rule.l)) { tellUser('アクセス制限を保存できませんでした：置き場が見つかりません。'); return null; }
  if (Acl.rules(project.id).some(r => r.l === rule.l && r.p === rule.p && r.id !== item.d.oldId)) {
    tellUser(`アクセス制限を保存できませんでした：「${rule.p || '（置き場全体）'}」には、すでに制限があります。ホームタブの一覧の「編集」から変更してください。`);
    return null;
  }
  Acl.upsert(project, rule, item.d.oldId);
  Audit.log(item.d.oldId ? 'アクセス制限の変更' : 'アクセス制限の追加', project, item.u, Acl.describe(project, rule), '成功',
    `ユーザー ${rule.users.join(' ') || 'なし'}／グループ ${rule.groups.map(g => '@' + g.handle).join(' ') || 'なし'}／チャンネル ${rule.channels.join(' ') || 'DMのみ'}${rule.write ? '／保存も制限' : ''}`);
  refreshMenus_(item.u, item.ru);
  tellUser(`✅ アクセス制限を保存しました：${Acl.describe(project, rule)}`);
  return null;
}

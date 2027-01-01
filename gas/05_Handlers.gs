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
    try { Slack.post(req.channel, req.threadTs, { text: '⚠️ ' + err.message }); } catch (e) { /* noop */ }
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
    return ephemeral({ text: '⚠️ ' + err.message });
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
  const index = ProjectIndex.cached(project);
  const base = {
    kind: 'doc', request: req.text, user: req.user, channel: req.channel,
    threadTs: req.threadTs || null, flat: !!req.isDm && !req.threadTs, log: [],
  };
  const show = msg => (replaceTs ? Slack.update(req.channel, replaceTs, msg) : postTo_(req, msg));

  if (index) {
    const vis = Acl.visibleFolders(project, ProjectIndex.folderList(project, index, 'sources'), req.user, req.channel);
    const job = Jobs.create(project, Object.assign(base, {
      step: 'await_template',
      candidates: Templates.rank((index.templates && index.templates.items) || [], req.text).map(t => t.id),
      folders: vis.folders, hiddenFolders: vis.hidden,
    }));
    show(SlackUI.selection(project, job, index));
    return job;
  }
  const ack = show({ text: '⏳ テンプレート置き場とフォルダを確認しています…' });
  const job = Jobs.create(project, Object.assign(base, { step: 'select', statusTs: replaceTs || ack.ts }));
  Queue.enqueue({ p: project.id, j: job.id });
  return job;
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
    tell_(payload, '⚠️ ' + err.message);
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
  const id = action.action_id.replace(/_\d+$/, ''); // 同じブロック内のボタンは tpl_pick_0, tpl_pick_1 … と番号付き
  const user = payload.user.id;
  let v = {};
  try { v = JSON.parse(action.value || (action.selected_option && action.selected_option.value) || '{}'); } catch (e) { /* noop */ }

  if (id === 'opt_web' || id === 'scope' || id === 'acl_sheet') return; // 選択状態はボタンを押したときにまとめて読む／表を開くリンク
  if (id === 'menu_open') {
    return Slack.respond(payload.response_url, Object.assign({ response_type: 'ephemeral', replace_original: false }, SlackUI.menuMessage(Registry.list(), isAdmin_(user))));
  }
  if (id === 'menu_refresh') return refreshMenus_(user, isMenuMessage_(payload) ? payload.response_url : null);
  if (['proj_new', 'proj_edit', 'proj_delete', 'src_add', 'tpl_set', 'loc_menu', 'loc_menu_seed', 'acl_add', 'acl_menu'].indexOf(id) >= 0) return onManage_(payload, id, v, user);
  if (id === 'proj_pick' || id === 'proj_pick_menu') return onProjectPick_(payload, v);

  const project = Registry.get(v.p);
  if (!project) return tell_(payload, '案件が見つかりません（削除された可能性があります）。');
  const job = v.j && Jobs.load(project, v.j);
  if (!job) return tell_(payload, 'この依頼の情報が見つかりません。もう一度依頼してください。');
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
  if (req.zip) return beginZipJob_(project, req, payload.container && payload.container.message_ts);
  beginJob_(project, req, payload.container && payload.container.message_ts);
}

/* ───────── 依頼ごとの操作 ───────── */
function onJobAction_(payload, project, job, id, v) {
  const user = payload.user.id;
  const msgTs = payload.container && payload.container.message_ts;
  const blocks = payload.message && payload.message.blocks;
  const already = () => tell_(payload, 'この操作はすでに処理済みです。');
  const state = (payload.state && payload.state.values) || {};

  switch (id) {
    case 'tpl_pick': case 'tpl_menu': case 'tpl_web': {
      if (job.step !== 'await_template') return already();
      const web = state.opt && state.opt.opt_web && (state.opt.opt_web.selected_options || []).length > 0;
      const scopeKeys = ((state.scope && state.scope.scope && state.scope.scope.selected_options) || []).map(o => o.value);
      job.mode = id === 'tpl_web' ? 'web' : 'template';
      job.templateId = job.mode === 'template' ? v.t : null;
      if (job.mode === 'template') {
        const idx = ProjectIndex.cached(project);
        const t = idx && idx.templates && idx.templates.items.filter(x => x.id === v.t)[0];
        job.templateName = t ? t.name : '';
      }
      job.useWeb = job.mode === 'web' || web;
      job.scope = (job.folders || []).filter(f => scopeKeys.indexOf(f.k) >= 0).map(f => ({ l: f.l, p: f.p }));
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
      job.log = [`✅ ${job.mode === 'web' ? 'Webの事例から作成' : `テンプレート「${job.templateName}」`}を選択（<@${user}>）　検索範囲：${job.scopeLabel}`];
      Jobs.save(job);
      Slack.update(job.channel, msgTs, SlackUI.progress(job, '⏳ 準備しています…（1分ほどで始まります）'));
      Queue.enqueue({ p: project.id, j: job.id });
      return;
    }
    case 'job_cancel':
      if (['await_template', 'await_template_ok', 'await_zip'].indexOf(job.step) < 0) return already();
      if (job.kind === 'zip') Pipeline.zipCleanup_(job);
      job.step = 'cancelled';
      Jobs.save(job);
      return Slack.update(job.channel, msgTs, SlackUI.resolved(blocks, `取り消しました（<@${user}>）`));

    case 'tpl_save': // 保存先フォルダを選ぶモーダル
      if (job.step !== 'await_template_ok') return already();
      return Slack.openView(payload.trigger_id, SlackUI.saveModal('template', { p: project.id, j: job.id, ts: msgTs }, project, job));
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
        if (!folders.length) return tell_(payload, job.usedRules && job.usedRules.length
          ? '🔒 アクセス制限のあるフォルダの内容を使ったため、保存できるのは同じ制限のフォルダの中だけですが、あなたが保存できるフォルダがありません。'
          : '🔒 あなたが保存できるフォルダがありません。');
        return Slack.openView(payload.trigger_id, SlackUI.saveModal('place', { p: project.id, j: job.id, ts: msgTs }, project, Object.assign({}, job, { folders })));
      }
    case 'zip_open': {
      if (job.step !== 'await_zip') return already();
      const folders = Acl.filterWritable(project, job.folders, user, []);
      if (!folders.length) return tell_(payload, '🔒 あなたが配置できるフォルダがありません。');
      return Slack.openView(payload.trigger_id, SlackUI.zipModal({ p: project.id, j: job.id, ts: msgTs }, project, job, folders));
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

  if (!isAdmin_(user)) { errors[(view.blocks.filter(b => b.type === 'input')[0] || {}).block_id] = '管理者だけが変更できます。'; return fail(); }
  const convs = b => (vals[b] && vals[b].v && vals[b].v.selected_conversations) || [];
  const tasks = [];
  /** URL欄と認証欄から置き場を作る。エラーは該当欄に出す */
  const buildLoc = (urlBlock, authBlock, labelBlock) => {
    if (!val(urlBlock)) { if (val(authBlock)) errors[urlBlock] = 'トークンを使う場合はURLも入力してください。'; return null; }
    try { return Locations.build(val(urlBlock), val(authBlock), labelBlock ? val(labelBlock) : ''); } catch (e) { errors[e.field === 'auth' ? authBlock : urlBlock] = e.message; return null; }
  };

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
    const raw = val('folder');
    const sep = raw.indexOf('|');
    const l = raw.slice(0, sep), p = raw.slice(sep + 1);
    const project = Registry.must(meta.p);
    const users = (vals.users && vals.users.v && vals.users.v.selected_users) || [];
    const groups = ((vals.groups && vals.groups.v && vals.groups.v.selected_options) || [])
      .map(o => ({ id: o.value, handle: String(o.text.text).replace(/^@/, '').replace(/（.*$/, '') }));
    const write = ((vals.opts && vals.opts.v && vals.opts.v.selected_options) || []).some(o => o.value === 'write');
    if (sep < 0 || !findLocation_(project, l)) errors.folder = 'フォルダを選んでください。';
    else if (Acl.rules(project.id).some(r => r.l === l && r.p === p && r.id !== meta.r)) errors.folder = 'このフォルダには、すでにアクセス制限があります。一覧の「編集」から変更してください。';
    if (!users.length && !groups.length) errors.users = '許可するユーザーか、ユーザーグループを1つ以上選んでください。';
    if (Object.keys(errors).length) return fail();
    const rule = { l, p, users, groups, channels: convs('channels'), write };
    Acl.upsert(project, rule, meta.r);
    Audit.log(meta.r ? 'アクセス制限の変更' : 'アクセス制限の追加', project, user, Acl.describe(project, rule), '成功',
      `ユーザー ${users.join(' ') || 'なし'}／グループ ${groups.map(g => '@' + g.handle).join(' ') || 'なし'}／チャンネル ${rule.channels.join(' ') || 'DMのみ'}${write ? '／保存も制限' : ''}`);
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
  }

  refreshMenus_(user, meta.ru);
  tasks.forEach(t => Queue.enqueue(t));
  return text_(''); // モーダルを閉じる
}

/** 保存先フォルダのモーダル（生成物 / テンプレート） */
function onSaveSubmit_(cb, meta, val, errors, fail, user) {
  const project = Registry.must(meta.p);
  const job = Jobs.load(project, meta.j);
  const tpl = cb === 'save_template';
  if (!job || job.step !== (tpl ? 'await_template_ok' : 'await_approval')) { errors.folder = 'この操作はすでに処理済みです。'; return fail(); }

  const folder = ((tpl ? job.tplFolders : job.folders) || []).filter(f => f.k === val('folder'))[0];
  if (!folder) errors.folder = '保存先フォルダを選んでください。';
  let newDir = '';
  try { newDir = normalizeNewDir_(val('newdir')); } catch (e) { errors.newdir = e.message; }
  const name = val('fname');
  if (!name) errors.fname = tpl ? 'テンプレート名を入力してください。' : 'ファイル名を入力してください。';
  if (Object.keys(errors).length) return fail();

  const dir = joinPath_(folder.p, newDir);
  const loc = findLocation_(project, folder.l);
  if (!loc) { errors.folder = '置き場が見つかりません（削除された可能性があります）。'; return fail(); }
  if (!tpl && !Acl.filterWritable(project, [{ l: folder.l, p: dir }], user, job.usedRules).length) { errors.folder = '🔒 このフォルダには保存できません。'; return fail(); }
  const fileName = normalizeFileName_(tpl ? safeFileName_(name) : name, 'document');
  const path = joinPath_(dir, fileName);
  const where = `${Locations.short(loc)} › ${path}`;

  if (tpl) {
    if ((job.tplPaths || []).indexOf(path) >= 0) { errors.fname = '同じ名前のテンプレートがそのフォルダにあります。別の名前にしてください。'; return fail(); }
    job.newTemplate.name = name;
    job.tplTarget = { l: loc.id, path };
    job.step = 'save_template';
    job.approvedTemplateBy = user;
  } else {
    job.target = { l: loc.id, path, dir };
    job.step = 'place';
    job.approvedBy = user;
  }
  Jobs.save(job);
  Registry.update(project.id, p => { p.lastDir = p.lastDir || {}; p.lastDir[(tpl ? 'tpl_' : '') + loc.id] = dir; });

  const line = tpl
    ? `⏳ <@${user}> さんの承認で、テンプレートを \`${esc_(where)}\` に追加してから作成します…`
    : `⏳ <@${user}> さんの承認で、\`${esc_(where)}\` に追加しています…`;
  try {
    const cur = tpl ? job.proposalBlocks : job.resultBlocks;
    Slack.update(job.channel, meta.ts, SlackUI.resolved(cur, line));
  } catch (e) { console.warn(e); }
  Queue.enqueue({ p: project.id, j: job.id });
  return text_('');
}

/** ZIPの配置先モーダル */
function onZipSubmit_(meta, vals, val, errors, fail, user) {
  const project = Registry.must(meta.p);
  const job = Jobs.load(project, meta.j);
  if (!job || job.step !== 'await_zip') { errors.folder = 'この操作はすでに処理済みです。'; return fail(); }
  const folder = (job.folders || []).filter(f => f.k === val('folder'))[0];
  if (!folder) errors.folder = '配置先フォルダを選んでください。';
  let newDir = '';
  try { newDir = normalizeNewDir_(val('newdir')); } catch (e) { errors.newdir = e.message; }
  if (Object.keys(errors).length) return fail();
  const base = joinPath_(folder.p, newDir);
  if (!Acl.filterWritable(project, [{ l: folder.l, p: base }], user, []).length) { errors.folder = '🔒 このフォルダには配置できません。'; return fail(); }

  // 要確認ファイルの振り分け先
  job.zip.items.forEach(x => {
    const sel = vals['u_' + x.i] && vals['u_' + x.i].v && vals['u_' + x.i].v.selected_option;
    if (x.dest !== null || !sel || sel.value === '-') return;
    x.dest = joinPath_(sel.value === '/' ? '' : sel.value, basename_(x.path));
    x.reason = `要確認 → <@${user}> さんが指定`;
  });
  job.zip.target = { l: folder.l, base };
  job.zip.policy = val('policy') || 'rename';
  job.zipApprovedBy = user;
  job.step = 'zip_place';
  Jobs.save(job);
  const loc = findLocation_(project, folder.l);
  const n = job.zip.items.filter(x => x.dest !== null).length;
  try {
    Slack.update(job.channel, meta.ts, SlackUI.resolved(job.zipPlanBlocks, `⏳ <@${user}> さんの承認で、\`${esc_(Locations.short(loc))} › ${esc_(base || '（いちばん上の階層）')}\` に ${n}件を配置しています…`));
  } catch (e) { console.warn(e); }
  Queue.enqueue({ p: project.id, j: job.id });
  return text_('');
}

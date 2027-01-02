/**
 * 04_UI.gs
 * Slackに表示する画面（Block Kit）
 *  - ホームタブ / メニュー：案件・ソース置き場・テンプレート置き場の登録と削除
 *  - モーダル：案件の登録・編集、置き場の追加、保存先フォルダの選択（既存フォルダ or 新しいフォルダ名）
 *  - 依頼の流れ：テンプレート選択（検索するフォルダも選べる）→ 進捗
 *              →（Web事例の構成案：テンプレートに追加してよいか）→ 結果（ソース置き場に追加してよいか）
 */

const SlackUI = {
  /* ───────── 共通部品 ───────── */
  btn(text, actionId, value, style, confirm) {
    const b = { type: 'button', action_id: actionId, text: { type: 'plain_text', text: String(text).slice(0, 75), emoji: true } };
    if (value !== undefined) b.value = typeof value === 'string' ? value : JSON.stringify(value);
    if (style) b.style = style;
    if (confirm) b.confirm = confirm;
    return b;
  },
  section(text, accessory) {
    const s = { type: 'section', text: { type: 'mrkdwn', text: String(text).slice(0, 2990) } };
    if (accessory) s.accessory = accessory;
    return s;
  },
  context(text) { return { type: 'context', elements: [{ type: 'mrkdwn', text: String(text).slice(0, 2990) }] }; },
  actions(elements, blockId) { const a = { type: 'actions', elements: elements.filter(Boolean) }; if (blockId) a.block_id = blockId; return a; },
  option(text, value) {
    return { text: { type: 'plain_text', text: String(text).slice(0, 75), emoji: true }, value: (typeof value === 'string' ? value : JSON.stringify(value)).slice(0, 150) };
  },
  confirm(title, text, ok) {
    return { title: { type: 'plain_text', text: title.slice(0, 100) }, text: { type: 'mrkdwn', text: text.slice(0, 300) }, confirm: { type: 'plain_text', text: ok || 'OK' }, deny: { type: 'plain_text', text: '戻る' } };
  },
  input(blockId, label, element, opt) {
    opt = opt || {};
    const b = { type: 'input', block_id: blockId, label: { type: 'plain_text', text: label }, element: Object.assign({ action_id: 'v' }, element), optional: !!opt.optional };
    if (opt.hint) b.hint = { type: 'plain_text', text: opt.hint.slice(0, 2000) };
    return b;
  },
  textInput(initial, placeholder, extra) {
    const e = Object.assign({ type: 'plain_text_input' }, extra || {});
    if (initial) e.initial_value = String(initial);
    if (placeholder) e.placeholder = { type: 'plain_text', text: placeholder.slice(0, 150) };
    return e;
  },
  /** 長いパスは先頭を省いて75文字に収める */
  pathLabel_(path) {
    if (!path) return '（いちばん上の階層）';
    return path.length > 72 ? '…' + path.slice(-71) : path;
  },

  /**
   * フォルダの選択肢（置き場ごとのグループ）
   * @param folders [{k, l, p}]  ジョブに保存したフォルダ一覧
   * @param locs    置き場の配列（表示名・並び順に使う）
   * @param rootLabel ルートの表示名
   */
  folderGroups_(folders, locs, rootLabel) {
    const groups = [];
    let total = 0;
    locs.forEach(l => {
      const mine = folders.filter(f => f.l === l.id);
      const opts = [];
      for (const f of mine) {
        if (total >= APP.MAX_SELECT_OPTIONS) break;
        opts.push(this.option((f.r ? '🔒 ' : '') + (f.p ? this.pathLabel_(f.p) : rootLabel), folderVal_(f)));
        total++;
      }
      if (opts.length) groups.push({ label: { type: 'plain_text', text: Locations.short(l).slice(0, 75) }, options: opts });
    });
    return groups;
  },

  /* ───────── ヘルプ・メニュー ───────── */
  help(admin) {
    const t = '*DocBot の使い方*\n' +
      '1. チャンネルで `@DocBot 要件定義書の非機能要件を作って` のように依頼します（DMや `/docbot 依頼文` でも可）\n' +
      '2. 「どのような内容を希望しますか？」と3つの選択肢が出ます。使うテンプレートとその理由、検索の設定もここで確認・変更できます\n' +
      '3. 選ぶと資料を集めて、まず簡単な要約を出します（コマンドや手順などは原文のまま）\n' +
      '4. 「ドキュメントを生成しますか？」で生成すると、テンプレートに沿って作り、ファイルで添付します\n' +
      '5. できた文書をソース置き場に追加してよいか確認します。保存先のフォルダは選ぶか、新しいフォルダ名を指定できます。追加すると次回から検索対象になります\n\n' +
      '合うテンプレートが無いときは、Webの公開事例から文書の特徴を抜き出したテンプレート（Markdown）を作り、追加してよいか確認します。\n' +
      '*ZIPの振り分け*：ZIPを添付して `@DocBot` とメンション（またはDMで送信）すると、Geminiが種別を判定し、フォルダ構成に沿って配置する案を出します。\n' +
      '*アクセス制限*：🔒の付いたフォルダは、許可された人が、BotとのDMか指定されたチャンネルで依頼したときだけ検索されます。\n' +
      '`メニュー` と送るか、アプリの「ホーム」タブで、案件・ソース置き場・テンプレート置き場を登録・削除できます。';
    return { text: 'DocBot の使い方', blocks: [this.section(t), this.actions([this.btn('⚙️ メニューを開く', 'menu_open', '{}', 'primary'), admin ? this.btn('＋ 案件を登録', 'proj_new', '{}') : null])] };
  },

  intro_(admin) {
    return [
      { type: 'header', text: { type: 'plain_text', text: '📄 DocBot', emoji: true } },
      this.section('チャンネルで `@DocBot 〇〇を作って` と依頼すると、テンプレートを選ぶ画面が出ます。\n' +
        'ここでは案件ごとに *ソース置き場*（資料を探す場所・生成物の追加先）と *テンプレート置き場* を登録します。どちらも GitHub か Google Drive のURLを貼るだけです。'),
      admin ? this.actions([this.btn('＋ 案件を登録', 'proj_new', '{}', 'primary'), this.btn('🔄 表示を更新', 'menu_refresh', '{}')]) : this.context('案件の登録・削除は管理者だけができます。'),
      { type: 'divider' },
    ];
  },

  projectBlocks(p, admin) {
    const v = o => Object.assign({ p: p.id }, o);
    const blocks = [];
    const ch = (p.channels || []).length ? p.channels.map(c => `<#${c}>`).join(' ') : '指定なし（依頼文に案件名を書くか、呼び出し時に選びます）';
    blocks.push(this.section(`*📁 ${esc_(p.name)}*\n対象チャンネル：${ch}`));

    blocks.push(this.context('*ソース置き場*　資料を探す場所。生成物の追加先にもなります'));
    if (!(p.sources || []).length) blocks.push(this.section('_まだありません。「＋ ソース置き場を追加」から登録してください。_'));
    (p.sources || []).forEach(l => {
      const out = p.outputSourceId === l.id || (!p.outputSourceId && p.sources[0].id === l.id) ? '　📥 追加先の初期値' : '';
      const err = l.status === 'error' && l.detail ? `\n_${esc_(l.detail).slice(0, 200)}_` : '';
      const menu = admin ? {
        type: 'overflow', action_id: 'loc_menu',
        options: [this.option('🔌 接続を確認し直す', v({ a: 'check', l: l.id })), this.option('🗑 この置き場を削除', v({ a: 'remove', l: l.id }))],
      } : null;
      blocks.push(this.section(esc_(Locations.display(l)) + out + err, menu));
    });

    blocks.push(this.context('*テンプレート置き場*　テンプレート（Markdown）を置いておく場所'));
    const t = p.templateStore;
    if (!t) {
      blocks.push(this.section('_未設定です。設定すると、依頼のたびにテンプレートを選べます。_'));
    } else {
      const err = t.status === 'error' && t.detail ? `\n_${esc_(t.detail).slice(0, 200)}_` : '';
      const menu = {
        type: 'overflow', action_id: 'loc_menu',
        options: [this.option('📋 テンプレート一覧を見る', v({ a: 'list', l: t.id }))].concat(admin ? [
          this.option('🔌 接続を確認し直す', v({ a: 'check', l: t.id })),
          this.option('✨ サンプルテンプレートを書き込む', v({ a: 'seed', l: t.id })),
          this.option('🗑 テンプレート置き場を解除', v({ a: 'remove', l: t.id })),
        ] : []),
      };
      blocks.push(this.section(esc_(Locations.display(t)) + (t.count !== undefined ? `（${t.count}件）` : '') + err, menu));
    }

    if (admin && (p.sources || []).length) {
      const rules = Acl.rules(p.id);
      const sheetUrl = AclStore.url();
      blocks.push(this.section('*🔒 アクセス制限*　許可した人だけが検索できるフォルダ（この欄は管理者にだけ表示）\n' +
        'スプレッドシートで直接、まとめて編集することもできます（5分以内に反映）。' +
        (Props.get('ADMIN_USER_IDS') ? '' : '\n⚠️ ADMIN_USER_IDS が未設定のため、だれでも制限を変更できます。スクリプトプロパティで管理者を指定してください。'),
      sheetUrl ? { type: 'button', action_id: 'acl_sheet', url: sheetUrl, text: { type: 'plain_text', text: '📊 表で編集', emoji: true } } : null));
      if (!rules.length) blocks.push(this.section('_ありません。すべてのフォルダを全員が検索できます。_'));
      rules.forEach(r => {
        blocks.push(this.section(this.aclLine_(p, r), {
          type: 'overflow', action_id: 'acl_menu',
          options: [this.option('✏️ 編集', v({ a: 'edit', r: r.id })), this.option('🗑 制限を解除', v({ a: 'remove', r: r.id }))],
        }));
      });
    }
    if (admin) {
      blocks.push(this.actions([
        this.btn('＋ ソース置き場を追加', 'src_add', v({})),
        this.btn(t ? '📄 テンプレート置き場を変更' : '📄 テンプレート置き場を設定', 'tpl_set', v({})),
        (p.sources || []).length ? this.btn('🔒 アクセス制限を追加', 'acl_add', v({})) : null,
        this.btn('✏️ 編集', 'proj_edit', v({})),
        this.btn('🗑 案件を削除', 'proj_delete', v({}), 'danger',
          this.confirm('案件を削除', `「${p.name}」の登録を削除します。GitHubやGoogle Driveの中身は消えません。`, '削除する')),
      ]));
    }
    blocks.push({ type: 'divider' });
    return blocks;
  },

  projectsWithin_(projects, admin, head, max) {
    const blocks = head.slice();
    if (!projects.length) {
      blocks.push(this.section(admin ? '_まだ案件がありません。「＋ 案件を登録」から始めてください。_' : '_まだ案件がありません。管理者に登録を依頼してください。_'));
      return blocks;
    }
    let shown = 0;
    for (const p of projects) {
      const pb = this.projectBlocks(p, admin);
      if (blocks.length + pb.length > max - 1) break;
      Array.prototype.push.apply(blocks, pb);
      shown++;
    }
    if (shown < projects.length) blocks.push(this.context(`ほか ${projects.length - shown} 件の案件はアプリの「ホーム」タブで確認できます。`));
    return blocks;
  },

  home(projects, admin) { return { type: 'home', blocks: this.projectsWithin_(projects, admin, this.intro_(admin), 100) }; },
  menuMessage(projects, admin) { return { text: 'DocBot メニュー', blocks: this.projectsWithin_(projects, admin, this.intro_(admin), 50) }; },

  noProject(admin) {
    return {
      text: '案件が未登録です',
      blocks: [this.section('まだ案件が登録されていません。案件名と、資料の置き場（GitHub・Google Drive）を登録すると使えます。'),
        admin ? this.actions([this.btn('＋ 案件を登録', 'proj_new', '{}', 'primary')]) : this.context('管理者に登録を依頼してください。')],
    };
  },

  /* ───────── 登録用モーダル ───────── */
  projectModal(meta, project) {
    const edit = !!project;
    const blocks = [
      this.input('name', '案件名', this.textInput(edit ? project.name : '', '例: 会計システム刷新', { max_length: 40 })),
      this.input('channels', '使うチャンネル', Object.assign({
        type: 'multi_conversations_select', placeholder: { type: 'plain_text', text: 'チャンネルを選ぶ' },
        filter: { include: ['public', 'private'], exclude_bot_users: true },
      }, edit && (project.channels || []).length ? { initial_conversations: project.channels } : {}),
      { optional: true, hint: 'このチャンネルで呼ぶと自動でこの案件になります。空欄なら、依頼文に案件名を書くか呼び出し時に選びます。' }),
    ];
    if (!edit) {
      blocks.push({ type: 'divider' },
        this.section('*ソース置き場*（任意・あとから追加できます）\n資料を探す場所です。生成物の追加先にもなります。'),
        this.input('src_url', 'ソース置き場のURL', this.textInput('', 'https://github.com/owner/repo'), { optional: true, hint: Locations.HINT_URL }),
        this.input('src_auth', 'GitHubのトークン', this.textInput('', '空欄なら既定のトークン'), { optional: true, hint: Locations.HINT_AUTH }),
        { type: 'divider' },
        this.section('*テンプレート置き場*（任意）\nテンプレート（Markdown）を置いておく場所です。空のフォルダを指定して、あとでサンプルを書き込むこともできます。'),
        this.input('tpl_url', 'テンプレート置き場のURL', this.textInput('', 'https://drive.google.com/drive/folders/…'), { optional: true, hint: Locations.HINT_URL }),
        this.input('tpl_auth', 'GitHubのトークン', this.textInput('', '空欄なら既定のトークン'), { optional: true, hint: Locations.HINT_AUTH }));
    } else if ((project.sources || []).length > 1) {
      const opts = project.sources.map(l => this.option(Locations.short(l), l.id));
      const cur = opts.filter(o => o.value === project.outputSourceId)[0] || opts[0];
      blocks.push(this.input('out_src', '生成物の追加先（初期値）', { type: 'static_select', options: opts, initial_option: cur },
        { hint: '保存時のフォルダ選択で、毎回変えることもできます。' }));
    }
    return {
      type: 'modal', callback_id: edit ? 'proj_edit' : 'proj_new', private_metadata: JSON.stringify(meta),
      title: { type: 'plain_text', text: edit ? '案件の編集' : '案件を登録' },
      submit: { type: 'plain_text', text: edit ? '保存' : '登録' }, close: { type: 'plain_text', text: 'キャンセル' }, blocks,
    };
  },

  locationModal(meta, project, role) {
    const tpl = role === 'template';
    const blocks = [this.context(`案件：*${esc_(project.name)}*`)];
    if (tpl) {
      blocks.push(this.section('テンプレートを置いておく場所を指定します。置いてある Markdown ファイル（.md）が、そのままテンプレートとして一覧に出ます。'));
      if (project.templateStore) blocks.push(this.context(`現在：${esc_(Locations.display(project.templateStore))}（保存すると置き換わります）`));
    } else {
      blocks.push(this.section('資料を探す場所を追加します。生成物の追加先にもなります。'));
    }
    blocks.push(
      this.input('url', 'URL', this.textInput('', tpl ? 'https://drive.google.com/drive/folders/…' : 'https://github.com/owner/repo/tree/main/docs'), { hint: Locations.HINT_URL }),
      this.input('auth', 'GitHubのトークン', this.textInput('', '空欄なら既定のトークン'), { optional: true, hint: Locations.HINT_AUTH }),
      this.input('label', '表示名', this.textInput('', '例: 設計ドキュメント'), { optional: true, hint: '空欄ならURLから自動で付けます。' }));
    return {
      type: 'modal', callback_id: 'loc_save', private_metadata: JSON.stringify(Object.assign({ role }, meta)),
      title: { type: 'plain_text', text: tpl ? 'テンプレート置き場' : 'ソース置き場を追加' },
      submit: { type: 'plain_text', text: '保存' }, close: { type: 'plain_text', text: 'キャンセル' }, blocks,
    };
  },

  /* ───────── 保存先フォルダのモーダル（生成物・テンプレート共通） ───────── */
  /**
   * @param kind 'place'（生成物をソース置き場へ）| 'template'（新テンプレートをテンプレート置き場へ）
   */
  saveModal(kind, meta, project, job) {
    const tpl = kind === 'template';
    const locs = tpl ? [project.templateStore] : (project.sources || []);
    const folders = (tpl ? job.tplFolders : job.folders) || [];
    const groups = this.folderGroups_(folders, locs, '（いちばん上の階層）');
    const initialKey = tpl ? job.tplDefaultKey : job.placeDefaultKey;
    const initialF = folders.filter(f => f.k === initialKey)[0];
    let initial = null;
    groups.forEach(g => g.options.forEach(o => { if (!initial && initialF && o.value === folderVal_(initialF)) initial = o; }));
    initial = initial || (groups[0] && groups[0].options[0]);

    const blocks = [
      this.section(tpl
        ? `新しいテンプレート *「${esc_(job.newTemplate.name)}」* を保存する場所を選んでください。`
        : `*「${esc_(job.plan.document_title)}」* をソース置き場に追加します。保存する場所を選んでください。`),
      this.input('folder', '保存先フォルダ', Object.assign({ type: 'static_select', option_groups: groups }, initial ? { initial_option: initial } : {}),
        { hint: tpl ? 'テンプレート置き場の中のフォルダです。' : 'ソース置き場の中のフォルダです。ソース置き場が複数あるときは、置き場ごとに分かれて表示されます。' }),
      this.input('newdir', '新しいフォルダ名（任意）', this.textInput('', '例: 設計書/2026年度', { max_length: 120 }),
        { optional: true, hint: '入力すると、上で選んだフォルダの中に新しく作って保存します。「/」で区切ると階層も作れます。' }),
    ];
    if (tpl) {
      blocks.push(this.input('fname', 'テンプレート名', this.textInput(job.newTemplate.name, '', { max_length: 60 }), { hint: 'ファイル名にもなります（.md）。' }));
    } else {
      blocks.push(this.input('fname', 'ファイル名', this.textInput(job.fileName, '', { max_length: 100 }), { hint: 'Markdown（.md）で保存します。同じ名前のファイルがあると上書きします。' }));
    }
    if (folders.length >= APP.MAX_SELECT_OPTIONS) blocks.push(this.context(`フォルダが多いため、上位 ${APP.MAX_SELECT_OPTIONS} 件だけ表示しています。見つからない場合は「新しいフォルダ名」に階層ごと入力してください（既にあればそこに保存します）。`));
    return {
      type: 'modal', callback_id: tpl ? 'save_template' : 'save_place', private_metadata: JSON.stringify(meta),
      title: { type: 'plain_text', text: tpl ? 'テンプレートの保存先' : '保存先を選ぶ' },
      submit: { type: 'plain_text', text: tpl ? '追加して作成' : '追加する' }, close: { type: 'plain_text', text: 'キャンセル' }, blocks,
    };
  },

  /* ───────── 依頼の流れ ───────── */
  projectPick(projects, reqKey) {
    const els = projects.slice(0, 5).map((p, i) => this.btn(p.name, 'proj_pick_' + i, { r: reqKey, p: p.id }, i === 0 ? 'primary' : undefined));
    const blocks = [this.section('どの案件のドキュメントですか？'), this.actions(els)];
    if (projects.length > 5) {
      blocks.push(this.actions([{
        type: 'static_select', action_id: 'proj_pick_menu', placeholder: { type: 'plain_text', text: 'ほかの案件から選ぶ' },
        options: projects.slice(0, 100).map(p => this.option(p.name, { r: reqKey, p: p.id })),
      }]));
    }
    blocks.push(this.context('依頼文に案件名を入れるか、メニューで案件にチャンネルを設定すると、この確認を省けます。'));
    return { text: 'どの案件のドキュメントですか？', blocks };
  },

  requestQuote_(text) { return '>' + esc_(String(text).replace(/\s+/g, ' ').slice(0, 300)); },

  /**
   * 依頼を受けたときの選択画面
   *  - 「どのような内容を希望しますか？」：種類の違う3つの選択肢（ボタン）
   *  - テンプレート：判定の結果と理由（合うものが無ければ、なぜ無いか）。右のメニューで変えられる
   *  - 検索の設定：「⚙️ 変更する」のモーダルで変える
   */
  intentSelection(project, job) {
    const v = o => Object.assign({ p: project.id, j: job.id }, o);
    const items = job.tplItems || [];
    const blocks = [this.section(`*${esc_(project.name)}* のドキュメントを作ります（<@${job.user}> さんの依頼）\n${this.requestQuote_(job.request)}`)];

    blocks.push(this.section('*どのような内容を希望しますか？*'));
    blocks.push(this.actions((job.options || []).map((o, i) => this.btn(o.label, 'intent_' + i, v({ n: i }), i === 0 ? 'primary' : undefined))));
    const descs = (job.options || []).filter(o => o.desc).map(o => `*${esc_(o.label)}*：${esc_(o.desc)}${o.kind === 'quote' ? '（原文をそのまま載せます）' : ''}`);
    if (descs.length) blocks.push(this.context(descs.join('\n')));

    // テンプレート（メッセージの中では単一選択だけを使う）
    const tplText = job.templateId
      ? `*テンプレート*：${esc_(job.templateName)}\n_${esc_(job.templateReason || '')}_`
      : `*テンプレート*：なし（ドキュメントにするときは、Webの公開事例から構成を作ります）\n⚠️ ${esc_(job.templateReason || '依頼に合うテンプレートが一覧にないため')}`;
    let menu = null;
    if (items.length) {
      const opts = [this.option('テンプレートを使わない（Webの事例から作る）', v({ t: '' }))].concat(items.slice(0, APP.MAX_SELECT_OPTIONS - 1).map(t => this.option(t.label || t.name, v({ t: t.id }))));
      const cur = opts.filter(o => JSON.parse(o.value).t === (job.templateId || ''))[0];
      menu = Object.assign({ type: 'static_select', action_id: 'tpl_choose', placeholder: { type: 'plain_text', text: 'テンプレートを変える' }, options: opts }, cur ? { initial_option: cur } : {});
    } else if (!project.templateStore && isAdmin_(job.user)) {
      menu = this.btn('📄 テンプレート置き場を設定', 'tpl_set', { p: project.id });
    }
    const tplBlock = this.section(tplText, menu);
    tplBlock.block_id = 'template';
    blocks.push(tplBlock);

    // 検索の設定（フォルダ・Web参考）はボタンから開くモーダルで選ぶ
    const settings = this.section(`*検索の設定*\n検索するフォルダ：${esc_(job.scopeLabel || 'すべて')}\nWebの公開事例：${job.useWebPref ? '参考にする' : '参考にしない'}`, this.btn('⚙️ 変更する', 'scope_open', v({})));
    settings.block_id = 'settings';
    blocks.push(settings);
    if (!(project.sources || []).length) blocks.push(this.context('ソース置き場が未登録のため、Webの事例とテンプレートだけで作成します。'));
    if (job.hiddenFolders) blocks.push(this.context('🔒 アクセス制限のため、選べないフォルダがあります。検索するにはBotとのDMか、許可されたチャンネルで依頼してください。'));
    blocks.push(this.actions([this.btn('やめる', 'job_cancel', v({}))]));
    blocks.push(this.context(`まず資料から簡単な要約を出し、ドキュメントにするかを確認します。${project.templateStore ? `　テンプレート置き場：${esc_(project.templateStore.label)}（${items.length}件）` : ''}`));
    return { text: 'どのような内容を希望しますか？', blocks };
  },

  /** 要約：短ければ本文をそのまま、長ければ要約だけ（本文は添付ファイル） */
  digest(project, job, inline) {
    const v = o => Object.assign({ p: project.id, j: job.id }, o);
    const picked = (job.context || []).filter(c => c.why);
    const body = inline ? mdToMrkdwn_(job.digest.body) : mdToMrkdwn_(job.digest.summary) + '\n_全文は添付ファイルにあります。_';
    const blocks = [
      this.section(`<@${job.user}> *${esc_(job.intent ? job.intent.label : '要約')}*　${esc_(job.plan.document_title)}`),
      this.section(body.slice(0, 2900)),
      this.context(`参照した資料 ${(job.context || []).length}件${picked.length ? `（うち ${picked.map(c => c.why).filter((w, i, a) => a.indexOf(w) === i).map(w => `${w} ${picked.filter(c => c.why === w).length}件`).join('・')}）` : ''}` +
        ((job.refMisses || []).length ? `　⚠️ 見つからない指定：${esc_(job.refMisses.slice(0, 3).join('、'))}` : '') +
        ((job.refBlocked || []).length ? `　🔒 読めない指定 ${job.refBlocked.length}件` : '')),
      { type: 'divider' },
      this.section(`*ドキュメントを生成しますか？*\n${job.templateId ? `テンプレート「${esc_(job.templateName)}」に沿って作り、ファイルで添付します。` : 'テンプレートが無いため、Webの公開事例から構成案を作り、確認してから作ります。'}`),
      this.actions([this.btn('📄 ドキュメントを生成する', 'doc_yes', v({}), 'primary'), this.btn('ここで終わる', 'doc_no', v({}))]),
    ];
    return { text: '要約：' + job.plan.document_title, blocks };
  },

  /** 検索の設定（検索するフォルダ・Webの公開事例）。新しいフォルダはここでは指定できない */
  scopeModal(meta, project, job) {
    const groups = this.folderGroups_(job.folders || [], project.sources || [], '（全体）');
    const keys = (job.scope || []).map(s => folderVal_(s));
    const init = [];
    groups.forEach(g => g.options.forEach(o => { if (keys.indexOf(o.value) >= 0) init.push(o); }));
    const blocks = [this.section('検索するフォルダと、Webの公開事例を参考にするかを選びます。')];
    if (groups.length) {
      blocks.push(this.input('scope', '検索するフォルダ', Object.assign({ type: 'multi_static_select', placeholder: { type: 'plain_text', text: 'すべて（全体を検索）' }, option_groups: groups },
        init.length ? { initial_options: init } : {}), { optional: true, hint: '選ばなければ、すべてのソース置き場の全体を検索します。新しいフォルダはここでは指定できません。' }));
    } else {
      blocks.push(this.context('ソース置き場が未登録のため、フォルダは選べません。'));
    }
    if (job.hiddenFolders) blocks.push(this.context('🔒 アクセス制限のため、選べないフォルダがあります。'));
    const webOpt = { text: { type: 'mrkdwn', text: '*Webの公開事例も参考にする*' }, description: { type: 'mrkdwn', text: 'テンプレートで作るときも、業界標準や公開事例を調べて反映します' }, value: 'web' };
    blocks.push(this.input('web', 'Webの公開事例', Object.assign({ type: 'checkboxes', options: [webOpt] }, job.useWebPref ? { initial_options: [webOpt] } : {}), { optional: true }));
    return {
      type: 'modal', callback_id: 'scope_save', private_metadata: JSON.stringify(meta),
      title: { type: 'plain_text', text: '検索の設定' },
      submit: { type: 'plain_text', text: '決定' }, close: { type: 'plain_text', text: 'キャンセル' }, blocks,
    };
  },

  progress(job, line) {
    const title = job.plan && job.plan.document_title ? job.plan.document_title : String(job.request).slice(0, 60);
    const how = job.mode === 'web' ? 'Webの事例から作成' : job.templateName ? `テンプレート：${job.templateName}` : '';
    const blocks = [this.section(`*📄 ${esc_(title)}*${how ? '　' + esc_(how) : ''}\n${line}`)];
    if (job.log && job.log.length) blocks.push(this.context(job.log.slice(-6).join('\n')));
    return { text: line, blocks };
  },

  /** Web事例から作ったテンプレート案：テンプレートに追加してよいか */
  proposal(project, job) {
    const tpl = Templates.parse(job.newTemplate.markdown);
    const feats = tpl.features ? mdToMrkdwn_(tpl.features).slice(0, 1200) : '';
    const heads = tpl.chapters.map(c => '• ' + esc_(c.title)).join('\n');
    const refs = (job.webRefs || []).slice(0, 5).map(r => `<${r.url}|${esc_(String(r.title).slice(0, 60))}>`).join('　');
    const v = o => Object.assign({ p: project.id, j: job.id }, o);
    const blocks = [
      this.section(`<@${job.user}> Webの公開事例から *「${esc_(job.newTemplate.name)}」* の特徴を抜き出し、テンプレート案を作りました。`),
    ];
    if (feats) blocks.push(this.section('*文書の特徴*\n' + feats));
    blocks.push(this.section('*章構成*\n' + (heads || '（章立てなし）')));
    if (refs) blocks.push(this.context('参考：' + refs));
    blocks.push({ type: 'divider' });
    if (project.templateStore) {
      blocks.push(this.section(`*このテンプレートを新しく追加してよいですか？*\n追加先：${esc_(Locations.display(project.templateStore))}（保存するフォルダは次の画面で選べます）\nどちらを選んでも、この構成で文書を作ります。`));
      blocks.push(this.actions([
        this.btn('📁 保存先を選んでテンプレートに追加', 'tpl_save', v({}), 'primary'),
        this.btn('追加せずに作成', 'tpl_ok', v({})),
        this.btn('やめる', 'job_cancel', v({})),
      ]));
    } else {
      blocks.push(this.section('テンプレート置き場が未設定のため、テンプレートとしては保存できません。この構成で文書を作りますか？'));
      blocks.push(this.actions([this.btn('この構成で作成', 'tpl_ok', v({}), 'primary'), this.btn('やめる', 'job_cancel', v({}))]));
    }
    return { text: `「${job.newTemplate.name}」のテンプレート案`, blocks };
  },

  /** 生成結果：本文は添付ファイルだけ（Slackには出さない）。ソース置き場に追加してよいか */
  result(project, job) {
    const ctx = [
      job.mode === 'web' ? 'Webの事例から作成' : `テンプレート：${esc_(job.templateName)}`,
      `参照した資料 ${(job.context || []).length}件`,
    ];
    if (job.scopeLabel) ctx.push(`検索範囲：${esc_(job.scopeLabel)}`);
    if (job.webRefs && job.webRefs.length) ctx.push(`Web参考 ${job.webRefs.length}件`);
    const v = o => Object.assign({ p: project.id, j: job.id }, o);
    const blocks = [
      this.section(`<@${job.user}> 📄 *${esc_(job.plan.document_title)}* を作りました。内容は添付ファイルを見てください。`),
      this.context(ctx.join('　・　')),
      { type: 'divider' },
    ];
    if (!(project.sources || []).length) {
      blocks.push(this.context('ソース置き場が未登録のため、追加はできません。メニューからソース置き場を登録すると、次回から追加できます。'));
      return { text: job.plan.document_title, blocks };
    }
    blocks.push(this.section('*ソース置き場に追加してよいですか？*\n追加すると、次回からの生成で資料として検索されます。保存するフォルダは次の画面で選ぶか、新しいフォルダ名を指定できます。'));
    blocks.push(this.actions([
      this.btn('📁 保存先を選んで追加する', 'place_open', v({}), 'primary'),
      this.btn('追加しない', 'place_ng', v({})),
    ]));
    return { text: job.plan.document_title, blocks };
  },

  /** 区切り線より後ろ（質問とボタン）を状態表示に差し替える */
  resolved(blocks, line) {
    const all = blocks || [];
    const cut = all.findIndex(b => b.type === 'divider');
    const kept = cut >= 0 ? all.slice(0, cut) : all.filter(b => b.type !== 'actions' && b.block_id !== 'settings' && b.block_id !== 'template' && !(b.type === 'section' && /検索するフォルダ|検索の設定|どのような内容を希望/.test(b.text && b.text.text)));
    kept.push(this.context(line));
    return { text: line.replace(/[*_`<>]/g, '').slice(0, 150), blocks: kept };
  },

  /* ───────── アクセス制限 ───────── */
  aclLine_(project, r) {
    const who = (r.users || []).map(u => `<@${u}>`).concat((r.groups || []).map(g => '@' + esc_(g.handle || g.id))).join(' ') || '（なし）';
    const ch = (r.channels || []).length ? r.channels.map(c => `<#${c}>`).join(' ') : 'BotとのDMだけ';
    const head = `🔒 *${esc_(Acl.describe(project, r))}*${r.row ? `　_（表の${r.row}行目）_` : ''}`;
    if (r.failsafe) return `${head}\n⚠️ ${esc_((r.problems || []).join(' / '))}\n→ 読めない行のため、管理者だけが使える状態にしています。表を直してください。`;
    const warn = (r.problems || []).length ? `\n⚠️ ${esc_(r.problems.join(' / '))}` : '';
    return `${head}\n許可：${who}\n使えるチャンネル：${ch}${r.write ? '　・　保存も許可した人だけ' : ''}${warn}`;
  },

  /** 「受け付けました」などのお知らせだけのモーダル */
  noticeModal(title, text) {
    return { type: 'modal', title: { type: 'plain_text', text: String(title).slice(0, 24) }, close: { type: 'plain_text', text: '閉じる' }, blocks: [this.section(text)] };
  },

  loadingModal(title) {
    return { type: 'modal', title: { type: 'plain_text', text: title }, close: { type: 'plain_text', text: '閉じる' }, blocks: [this.section('⏳ 読み込んでいます…')] };
  },

  /**
   * アクセス制限の追加・編集
   * @param folders [{l, p}]  ソース置き場のフォルダ一覧
   * @param groups  {groups:[{id, handle, name}], error?}
   */
  aclModal(meta, project, folders, groups, rule) {
    const val = (l, p) => `${l}|${p}`;
    const groupsByLoc = (project.sources || []).map(l => {
      const opts = folders.filter(f => f.l === l.id && val(f.l, f.p).length <= 150)
        .map(f => this.option(f.p ? this.pathLabel_(f.p) : '（置き場全体）', val(f.l, f.p)));
      if (rule && rule.l === l.id && !opts.some(o => o.value === val(rule.l, rule.p))) opts.unshift(this.option(rule.p || '（置き場全体）', val(rule.l, rule.p)));
      return { label: { type: 'plain_text', text: Locations.short(l).slice(0, 75) }, options: opts.slice(0, 100) };
    }).filter(g => g.options.length);
    let total = 0;
    groupsByLoc.forEach(g => { g.options = g.options.slice(0, Math.max(0, APP.MAX_SELECT_OPTIONS - total)); total += g.options.length; });
    const groupsOk = groupsByLoc.filter(g => g.options.length);
    let initial = null;
    if (rule) groupsOk.forEach(g => g.options.forEach(o => { if (o.value === val(rule.l, rule.p)) initial = o; }));

    const blocks = [
      this.section(`案件：*${esc_(project.name)}*\n選んだフォルダ（とその下のフォルダ）は、許可した人だけが検索できます。許可された人でも、検索できるのは *BotとのDM* か、下で指定した *チャンネル* の中だけです（結果がチャンネルの全員に見えるため）。`),
      this.input('folder', '制限するフォルダ', Object.assign({ type: 'static_select', option_groups: groupsOk }, initial ? { initial_option: initial } : {})),
      this.input('users', '許可するユーザー', Object.assign({ type: 'multi_users_select', placeholder: { type: 'plain_text', text: 'ユーザーを選ぶ' } },
        rule && rule.users && rule.users.length ? { initial_users: rule.users } : {}), { optional: true }),
    ];
    const gs = (groups.groups || []).slice(0, 100);
    if (gs.length) {
      const opts = gs.map(g => this.option(`@${g.handle}${g.name ? '（' + g.name + '）' : ''}`, g.id));
      const init = opts.filter(o => rule && (rule.groups || []).some(g => g.id === o.value));
      blocks.push(this.input('groups', '許可するユーザーグループ', Object.assign({ type: 'multi_static_select', placeholder: { type: 'plain_text', text: 'グループを選ぶ' }, options: opts },
        init.length ? { initial_options: init } : {}), { optional: true, hint: 'Slackのユーザーグループです。メンバーの増減はSlack側で行えば、ここは直す必要がありません。' }));
    } else {
      blocks.push(this.context('ユーザーグループ：' + esc_(groups.error || 'ワークスペースにユーザーグループがありません。')));
    }
    blocks.push(
      this.input('channels', '使えるチャンネル', Object.assign({ type: 'multi_conversations_select', placeholder: { type: 'plain_text', text: 'チャンネルを選ぶ' }, filter: { include: ['public', 'private'], exclude_bot_users: true } },
        rule && rule.channels && rule.channels.length ? { initial_conversations: rule.channels } : {}),
      { optional: true, hint: '空欄なら、BotとのDMでだけ検索できます。指定するのは、許可した人だけが参加しているチャンネルにしてください。' }),
      this.input('opts', 'オプション', Object.assign({ type: 'checkboxes', options: [{ text: { type: 'mrkdwn', text: '*保存（書き込み）も許可した人だけにする*' }, value: 'write' }] },
        rule && rule.write ? { initial_options: [{ text: { type: 'mrkdwn', text: '*保存（書き込み）も許可した人だけにする*' }, value: 'write' }] } : {}), { optional: true }));
    if (!Props.get('ADMIN_USER_IDS')) blocks.push(this.context('⚠️ スクリプトプロパティ ADMIN_USER_IDS が未設定のため、だれでもこの制限を変更できます。'));
    return {
      type: 'modal', callback_id: 'acl_save', private_metadata: JSON.stringify(meta),
      title: { type: 'plain_text', text: rule ? 'アクセス制限の編集' : 'アクセス制限を追加' },
      submit: { type: 'plain_text', text: '保存' }, close: { type: 'plain_text', text: 'キャンセル' }, blocks,
    };
  },

  /* ───────── ZIPの振り分け ───────── */
  zipPlan(project, job) {
    const z = job.zip;
    const v = o => Object.assign({ p: project.id, j: job.id }, o);
    const groups = ZipSort.summary(z.items, z.tree);
    const unsure = z.items.filter(x => x.dest === null);
    const lines = groups.slice(0, 25).map(g => `• \`${esc_(g.folder)}/\`　${g.items.length}件　${esc_(g.items.slice(0, 3).map(x => basename_(x.path)).join('、'))}${g.items.length > 3 ? ' ほか' : ''}`);
    const blocks = [
      this.section(`<@${job.user}> *${esc_(job.zipFile.name)}* の振り分け案を作りました（${z.items.length}ファイル・Geminiが判定）`),
      this.section(lines.join('\n') || '_振り分けられたファイルはありません。_'),
    ];
    if (unsure.length) {
      blocks.push(this.section(`⚠️ *要確認 ${unsure.length}件*（配置先の画面で振り分け先を選べます）\n` +
        unsure.slice(0, 8).map(x => `• ${esc_(x.path)}${x.suggest ? ' → 候補 `' + esc_(x.suggest) + '`' : ''}　_${esc_(x.reason || '')}_`).join('\n') + (unsure.length > 8 ? '\n…' : '')));
    }
    blocks.push(this.context(`フォルダ構成：${esc_(z.tree.source)}　全ファイルの一覧は添付の「振り分け案.md」にあります。`));
    blocks.push({ type: 'divider' });
    if (!(project.sources || []).length) {
      blocks.push(this.context('ソース置き場が未登録のため、配置はできません。'));
      return { text: '振り分け案', blocks };
    }
    blocks.push(this.section('*ソース置き場に配置してよいですか？*\n配置先（フォルダ構成の一番上にするフォルダ）・同じ名前のファイルがあったときの扱い・要確認ファイルの振り分け先は、次の画面で選べます。'));
    blocks.push(this.actions([this.btn('📁 配置先を選んで配置する', 'zip_open', v({}), 'primary'), this.btn('やめる', 'job_cancel', v({}))]));
    return { text: '振り分け案', blocks };
  },

  zipModal(meta, project, job, folders) {
    const z = job.zip;
    const groups = this.folderGroups_(folders, project.sources || [], '（いちばん上の階層）');
    const out = project.sources.filter(l => l.id === project.outputSourceId)[0] || project.sources[0];
    let initial = null;
    groups.forEach(g => g.options.forEach(o => { const f = parseFolderVal_(o.value, folders); if (!initial && f && f.l === out.id && !f.p) initial = o; }));
    initial = initial || (groups[0] && groups[0].options[0]);
    const radio = (t, v) => ({ text: { type: 'plain_text', text: t }, value: v });
    const blocks = [
      this.section(`*${esc_(job.zipFile.name)}* を配置します。選んだフォルダの中に、\`01_docs/\` などのフォルダ構成で置きます。`),
      this.input('folder', '配置先フォルダ', Object.assign({ type: 'static_select', option_groups: groups }, initial ? { initial_option: initial } : {})),
      this.input('newdir', '新しいフォルダ名（任意）', this.textInput('', '例: project-root', { max_length: 120 }),
        { optional: true, hint: '入力すると、上で選んだフォルダの中に新しく作り、そこを一番上にして配置します。' }),
      this.input('policy', '同じ名前のファイルがあったとき', { type: 'radio_buttons', options: [radio('日付を付けて別名で保存', 'rename'), radio('上書きする', 'overwrite'), radio('配置しない', 'skip')], initial_option: radio('日付を付けて別名で保存', 'rename') }),
    ];
    const unsure = z.items.filter(x => x.dest === null);
    const treeOpts = [this.option('配置しない', '-')].concat(z.tree.folders.slice(0, APP.MAX_SELECT_OPTIONS - 2).map(f => this.option(f.path, f.path)), [this.option('（いちばん上の階層）', '/')]);
    unsure.slice(0, 15).forEach(x => {
      const init = treeOpts.filter(o => o.value === (x.suggest || '-'))[0] || treeOpts[0];
      blocks.push(this.input('u_' + x.i, ('要確認：' + x.path).slice(0, 1900), { type: 'static_select', options: treeOpts, initial_option: init },
        { hint: (x.reason || '') + '　選んだフォルダの直下に置きます。' }));
    });
    if (unsure.length > 15) blocks.push(this.context(`残りの要確認ファイル ${unsure.length - 15}件は配置しません。`));
    if ((project.sources || []).some(l => l.type === 'github')) blocks.push(this.context('GitHubには `07_tmp/`（Git管理外推奨）のファイルは書き込みません。'));
    blocks.push(this.context('配置すると、配置先の CHANGELOG.md に記録します。README.md が無ければフォルダの説明を書いて作ります。'));
    return {
      type: 'modal', callback_id: 'save_zip', private_metadata: JSON.stringify(meta),
      title: { type: 'plain_text', text: 'ZIPの配置先' },
      submit: { type: 'plain_text', text: '配置する' }, close: { type: 'plain_text', text: 'キャンセル' }, blocks,
    };
  },

  templateList(project, index, admin) {
    if (!project.templateStore) return { text: 'テンプレート置き場が未設定です', blocks: [this.section(`*${esc_(project.name)}* はテンプレート置き場が未設定です。メニューから設定してください。`)] };
    const items = (index.templates && index.templates.items) || [];
    const lines = items.map(t => `• *${esc_(t.label || t.name)}*${t.description ? ' — ' + esc_(t.description).slice(0, 80) : ''}`);
    const blocks = [this.section(`*${esc_(project.name)} のテンプレート（${items.length}件）*\n` + (lines.join('\n') || '_まだありません。_'))];
    blocks.push(this.context(`置き場：${esc_(Locations.display(project.templateStore))}　.md ファイルを置く・消すだけで一覧に反映されます（最大10分ほどかかります）`));
    if (!items.length && admin) blocks.push(this.actions([this.btn('✨ サンプルテンプレートを書き込む', 'loc_menu_seed', { p: project.id, a: 'seed', l: project.templateStore.id })]));
    return { text: 'テンプレート一覧', blocks };
  },
};

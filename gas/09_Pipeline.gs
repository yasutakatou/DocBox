/**
 * 09_Pipeline.gs
 * ドキュメント生成の状態機械。Pipeline.step() が1ステップ進め、「続きがあるか」を返す。
 *
 *  [select：一覧のキャッシュが無いときだけ] → await_template（テンプレートと検索フォルダを選ぶ）
 *  → plan → pick（依頼文で指定されたファイル＋Geminiがファイル名の一覧から選んだ資料。15_References.gs）
 *  → retrieve（選んだ資料を先に読み、選んだフォルダをキーワードで検索）
 *     ├ テンプレートあり：[research_notes：Web参考ありのとき] → outline
 *     └ テンプレートなし：research_template（Web事例から特徴を抜き出したテンプレート案）
 *                       → await_template_ok（追加してよいか・保存先フォルダ）→ [save_template] → outline
 *  → write × 章数 → finalize → await_approval（ソース置き場に追加してよいか・保存先フォルダ）→ place → done
 */

const Pipeline = {
  step(project, job) {
    const fn = this['s_' + job.step] || RefSteps['s_' + job.step] || ZipSteps['s_' + job.step]; // 資料選びは 15_References.gs、ZIPは 13_Zip.gs
    if (!fn) return false; // await_* / done / cancelled / failed
    return fn.call(this, project, job);
  },

  status_(job, line, logLine) {
    if (logLine) (job.log = job.log || []).push(logLine);
    try {
      const msg = SlackUI.progress(job, line);
      if (job.statusTs) Slack.update(job.channel, job.statusTs, msg);
      else job.statusTs = Slack.post(job.channel, job.threadTs, msg).ts;
    } catch (e) { console.warn('status', e.message); }
  },

  /* 一覧のキャッシュが無かったときのテンプレート選択画面 */
  s_select(project, job) {
    const idx = ProjectIndex.refresh(project);
    job.candidates = Templates.rank((idx.templates && idx.templates.items) || [], job.request).map(t => t.id);
    job.tplItems = tplItemsOf_(idx);
    const vis = Acl.visibleFolders(project, ProjectIndex.folderList(project, idx, 'sources'), job.user, job.channel);
    job.folders = vis.folders;
    job.hiddenFolders = vis.hidden;
    job.step = 'await_template';
    Slack.update(job.channel, job.statusTs, SlackUI.selection(project, job, idx));
    return false;
  },

  /* ① 依頼の整理（表題・検索語・絞り込み） */
  s_plan(project, job) {
    let tplInfo = '（テンプレートなし。Webの公開事例から新しく作る）';
    if (job.mode === 'template') {
      const idx = ProjectIndex.cached(project) || ProjectIndex.refresh(project);
      const t = idx.templates && idx.templates.items.filter(x => x.id === job.templateId)[0];
      if (t) tplInfo = `${t.name}（章：${t.headings.join('、')}）`;
    }
    const plan = LLM.json({
      maxTokens: 1000,
      system: `あなたは「${project.name}」案件のドキュメント作成Botの受付担当です。依頼文と使うテンプレートから作業計画を作り、JSONだけを返してください。
{
  "document_title": "生成する文書の表題（日本語。案件名を含める）",
  "focus": "依頼が特定の章・観点に絞られている場合その内容。全体なら空文字",
  "search_keywords": ["ソースや既存資料を探す語。日本語と、コード上の識別子になりそうな英語を混ぜて3〜8個"],
  "web_query": "Webで公開事例を調べるための検索クエリ",
  "new_template": {"name": "テンプレートにない場合の文書の種類名（例: API設計書）", "description": "用途の説明", "aliases": ["別名"]}
}`,
      messages: [{ role: 'user', content: `# テンプレート\n${tplInfo}\n\n# 依頼文\n${job.request}` }],
    });
    plan.document_title = plan.document_title || job.request.slice(0, 40);
    plan.new_template = plan.new_template || {};
    plan.new_template.name = plan.new_template.name || plan.document_title;
    job.plan = plan;
    this.status_(job, '🔎 読む資料を選んでいます…', `✅ 依頼を整理：「${plan.document_title}」`);
    job.step = 'pick';
    return true;
  },

  /* ② ソース置き場の検索（選ばれたフォルダだけ） */
  s_retrieve(project, job) {
    const kws = normKeywords_((job.plan.search_keywords || []).concat(job.plan.focus ? [job.plan.focus] : []));
    const scope = job.scope || [];
    const all = [];
    const warnings = [];
    // アクセス制限：実際に検索を始めた人（ボタンを押した人）と、このチャンネルで判定する
    const allow = Acl.readPredicate(project, job.selectedBy || job.user, job.channel);
    (project.sources || []).forEach(loc => {
      const mine = scope.filter(s => s.l === loc.id);
      if (scope.length && !mine.length) return; // 範囲外の置き場は検索しない
      const within = mine.some(s => !s.p) ? [] : mine.map(s => s.p);
      try {
        createAdapter_(project, loc).search(kws, { limit: 10, within, allow: p => allow(loc.id, p) }).forEach(h => {
          all.push({ lid: loc.id, rel: h.path, path: `${loc.label} › ${h.path}`, url: h.url, text: h.text });
        });
      } catch (e) {
        console.warn('search', loc.id, e);
        warnings.push(`${loc.label}: ${String(e.message).slice(0, 120)}`);
      }
    });
    try { Library.search(project, kws, 5, scope, allow).forEach(d => all.push(d)); } catch (e) { console.warn('library', e); }

    // 同じURLの重複と、テンプレート置き場のファイルを除く
    const idx = ProjectIndex.cached(project);
    const tplUrls = idx && idx.templates ? idx.templates.items.map(t => t.url).filter(Boolean) : [];
    // 先に選んだ資料（依頼文で指定・Geminiが選択）を読む。キーワード検索で同じものが出ても重ねない
    const picked = readPickedFiles_(project, job);
    const seen = {};
    picked.forEach(d => { seen[d.lid + '|' + d.rel] = true; if (d.url) seen[d.url] = true; });
    const uniq = all.filter(d => {
      const k = d.url || d.path;
      if (seen[k] || (d.lid && seen[d.lid + '|' + d.rel]) || tplUrls.indexOf(d.url) >= 0) return false;
      seen[k] = true;
      return true;
    });

    // Geminiに渡す量の枠：指定されたファイル（長めに、合計4万文字まで）→ Geminiが選んだ資料 → キーワード検索の結果
    let used = 0;
    job.context = [];
    const push = (h, cap, limit) => {
      if (used >= limit) return;
      const text = snippet_(h.text, kws, cap).slice(0, limit - used);
      used += text.length;
      job.context.push({ path: h.path, url: h.url || '', text, lid: h.lid, rel: h.rel, why: h.why || '' });
    };
    picked.filter(h => h.why === '依頼文で指定').forEach(h => push(h, REF_LIMITS.PINNED_CHAR_CAP, 40000));
    picked.filter(h => h.why !== '依頼文で指定').forEach(h => push(h, APP.PER_DOC_CHAR_CAP, APP.SOURCE_CHAR_BUDGET));
    rankDocs_(uniq, kws, 14).forEach(h => push(h, APP.PER_DOC_CHAR_CAP, APP.SOURCE_CHAR_BUDGET));
    job.searchWarnings = warnings.concat(job.pickWarnings || []);

    // 制限付きフォルダの内容を使ったか（使った場合、保存先は同じ制限のフォルダの中に限る）
    const rules = Acl.rules(project.id);
    const usedRules = {};
    job.context.forEach(c => { const r = c.lid ? Acl.ruleFor(rules, c.lid, c.rel) : null; if (r) usedRules[r.id] = r; });
    job.usedRules = Object.keys(usedRules);
    if (job.usedRules.length) {
      Audit.log('制限付きフォルダの検索', project, job.selectedBy || job.user, job.usedRules.map(id => Acl.describe(project, usedRules[id])).join('、'), '許可', `チャンネル ${job.channel}／依頼「${String(job.request).slice(0, 80)}」`);
    }

    const found = `✅ ソースを検索（範囲：${job.scopeLabel || 'すべて'}）：${job.context.length}件` + (warnings.length ? `　⚠️ 読めなかった置き場 ${warnings.length}件` : '');
    if (job.mode === 'web') { job.step = 'research_template'; this.status_(job, '🌐 Webの公開事例を調べ、文書の特徴を抜き出しています…', found); }
    else if (job.useWeb) { job.step = 'research_notes'; this.status_(job, '🌐 Webの公開事例を調べています…', found); }
    else { job.step = 'outline'; this.status_(job, '📝 構成を準備しています…', found); }
    return true;
  },

  /* ③-a テンプレートにない文書：Web事例から「文書の特徴」を抜き出したテンプレート案を作る */
  s_research_template(project, job) {
    const nt = job.plan.new_template;
    const r = LLM.call({
      maxTokens: 6000,
      webSearch: true,
      system: `あなたはシステム開発・業務文書の標準や公開事例に詳しい調査担当です。
Google検索で「${nt.name}」の公開事例・テンプレート・業界標準（IPA、JIS/ISO/IEC/IEEE、官公庁ガイドラインなど）を複数調べ、
それらに共通する「文書の特徴」を抜き出して、特定の案件に依存しない汎用テンプレートを Markdown で作ってください。
文書の見本を書くのではなく、この種類の文書の目的・読み手・粒度・文体・章ごとに書くべき観点を書きます。
出力は次の2つのタグだけ。タグの外には何も書かないこと。

<template>
---
name: ${nt.name}
description: 用途の説明（1文）
aliases: 別名1, 別名2
---
# ${nt.name}

## 文書の特徴
- 目的：
- 読み手：
- 粒度：
- 文体：
- 図表：
- 参考にした基準・事例：
- よくある抜け：

## 章構成
### 1. 章名
この章に書くこと、必要な観点。表が適切なら表の見出し行も示す。
（5〜12章）

## チェックリスト
- 完成前に確かめること
</template>
<notes>
調査で分かった要点を箇条書きで。各項目の末尾に出典URLを付ける。
</notes>`,
      messages: [{ role: 'user', content: `依頼: ${job.request}\n文書の種類: ${nt.name}\n検索の手がかり: ${job.plan.web_query || ''}` }],
    });
    const md = extractTag_(r.text, 'template');
    if (!md || !Templates.parse(md).chapters.length) throw new Error('Webの事例からテンプレートを組み立てられませんでした');
    job.newTemplate = { name: Templates.parse(md).name || nt.name, markdown: md };
    job.webNotes = extractTag_(r.text, 'notes');
    job.webRefs = r.references.slice(0, 15);

    // 保存先フォルダの選択肢（テンプレート置き場）
    if (project.templateStore) {
      const idx = ProjectIndex.refresh(project);
      job.tplFolders = ProjectIndex.folderList(project, idx, 'template');
      job.tplPaths = (idx.templates && idx.templates.paths) || [];
      const last = (project.lastDir || {})['tpl_' + project.templateStore.id] || '';
      const def = job.tplFolders.filter(f => f.p === last)[0] || job.tplFolders[0];
      job.tplDefaultKey = def && def.k;
    }
    const ui = SlackUI.proposal(project, job);
    job.proposalBlocks = ui.blocks;
    job.proposalTs = Slack.post(job.channel, job.threadTs, ui).ts;
    this.status_(job, '💬 テンプレート案を作りました。下のメッセージで、テンプレートに追加するか選んでください。', `✅ Webの事例 ${job.webRefs.length}件からテンプレート案を作成`);
    job.step = 'await_template_ok';
    return false;
  },

  /* ③-b 承認されたテンプレートを、選ばれたフォルダへ保存 */
  s_save_template(project, job) {
    const res = Templates.saveNew(project, job);
    const where = `${Locations.short(project.templateStore)} › ${job.tplTarget.path}`;
    const line = `✅ <@${job.approvedTemplateBy}> さんの承認で、テンプレートを追加しました：` + (res && res.url ? `<${res.url}|${esc_(where)}>` : `\`${esc_(where)}\``);
    try { Slack.update(job.channel, job.proposalTs, SlackUI.resolved(job.proposalBlocks, line)); } catch (e) { console.warn(e); }
    this.status_(job, '📝 構成を準備しています…', '✅ テンプレートに追加：' + job.newTemplate.name);
    job.step = 'outline';
    return true;
  },

  /* ③-c テンプレートで作るときのWeb参考メモ */
  s_research_notes(project, job) {
    const r = LLM.call({
      maxTokens: 3000,
      webSearch: true,
      system: `Google検索で「${job.templateName || job.plan.document_title}」に関する公開事例・業界標準を調べ、文書を書くときに参考になる要点を箇条書きで返してください。各項目の末尾に出典URLを付けること。前置きは不要です。`,
      messages: [{ role: 'user', content: `依頼: ${job.request}\n検索の手がかり: ${job.plan.web_query || ''}` }],
    });
    job.webNotes = r.text.trim().slice(0, 6000);
    job.webRefs = r.references.slice(0, 15);
    this.status_(job, '📝 構成を準備しています…', `✅ Webの事例を ${job.webRefs.length}件 参照`);
    job.step = 'outline';
    return true;
  },

  /* ④ 章構成の決定 */
  s_outline(project, job) {
    let t;
    if (job.mode === 'web') {
      t = Templates.parse(job.newTemplate.markdown);
      t.name = job.newTemplate.name;
    } else {
      const loaded = Templates.load(project, job.templateId);
      t = loaded.parsed;
      t.name = t.name || loaded.item.name;
      job.templateName = loaded.item.name;
    }
    if (!ProjectIndex.cached(project)) ProjectIndex.refresh(project);
    job.tpl = { name: t.name, features: t.features, checklist: t.checklist, rules: Templates.rules(project) };
    let chapters = t.chapters;

    // 「要件定義書の非機能要件」のように一部だけ求められている場合は章を絞る
    if (job.plan.focus && chapters.length > 3) {
      const sel = LLM.json({
        maxTokens: 300,
        system: '依頼に必要な章の番号だけをJSONで返してください。形式: {"indices":[0,2]}。迷う場合は関連しそうな章も含めてください。',
        messages: [{ role: 'user', content: `依頼: ${job.request}\n絞り込み: ${job.plan.focus}\n\n章一覧:\n` + chapters.map((c, i) => `${i}: ${c.title}`).join('\n') }],
      });
      const picked = (sel.indices || []).filter(i => chapters[i]);
      if (picked.length) chapters = picked.map(i => chapters[i]);
    }
    job.sections = chapters;
    job.written = [];
    job.step = 'write';
    this.status_(job, `✍️ ${chapters.length}章を書きます…`, `✅ 構成：${chapters.length}章`);
    return true;
  },

  /* ⑤ 章ごとに生成（1回のAPI呼び出しを短く保ち、時間切れなら次回に持ち越す） */
  s_write(project, job) {
    const i = job.written.length;
    const sec = job.sections[i];
    this.status_(job, `✍️ ${i + 1}/${job.sections.length} 章目「${sec.title}」を書いています…`);

    const sources = (job.context || []).map(c => `### ${c.path}\n${c.text}`).join('\n\n') || '（関連するソースは見つかりませんでした）';
    const prev = job.written.join('\n\n');
    const r = LLM.call({
      maxTokens: 4000,
      system: `あなたは「${project.name}」案件のドキュメント作成担当です。テンプレートに書かれた「文書の特徴」に合わせて書いてください。

# 共通の書き方
${job.tpl.rules || CORE_RULES}

# この文書の特徴
${job.tpl.features || '（なし）'}

# 完成前のチェックリスト
${job.tpl.checklist || '（なし）'}

# 厳守事項
- 記述の根拠は「ソース抜粋」に置く。ソースから読み取れない事項は推測で埋めず「【要確認】」と書き、確認すべき点を添える
- ソースに基づく記述には（出典: パス）を付ける
- Markdownで、指定された1つの章だけを出力する。「## ${sec.title}」から書き始め、前置きやまとめの挨拶は書かない
- 表が適する内容はMarkdownの表にする`,
      messages: [{
        role: 'user', content:
          `# 依頼\n${job.request}\n\n# 文書の表題\n${job.plan.document_title}\n\n` +
          `# 全体の章構成\n${job.sections.map(s => '- ' + s.title).join('\n')}\n\n` +
          `# 今回書く章\n## ${sec.title}\n${sec.body}\n\n` +
          (prev ? `# ここまでに書いた章（末尾抜粋・重複を避ける）\n${prev.slice(-4000)}\n\n` : '') +
          (job.webNotes ? `# Web調査メモ\n${job.webNotes.slice(0, 4000)}\n\n` : '') +
          `# ソース抜粋\n${sources}`,
      }],
    });
    let out = r.text.trim();
    if (!/^#{1,3}\s/.test(out)) out = `## ${sec.title}\n\n` + out;
    job.written.push(out);
    if (job.written.length >= job.sections.length) job.step = 'finalize';
    return true;
  },

  /* ⑥ 出力：控えをDriveに保存、Slackに添付し、ソース置き場に追加してよいか尋ねる */
  s_finalize(project, job) {
    const meta = [
      `> 生成: DocBot（${project.name}） / ${fmtDate_(new Date())} / 依頼者 Slack:${job.user}`,
      `> テンプレート: ${job.mode === 'web' ? 'Webの事例から作成（' + job.newTemplate.name + '）' : job.templateName}　検索範囲: ${job.scopeLabel || 'すべて'}`,
      '> 「【要確認】」の箇所は人が確認・追記してください。',
    ].join('\n');
    const refs = [];
    if (job.context && job.context.length) {
      refs.push('## 参照した資料', '', ...job.context.map(c => (c.url ? `- [${c.path}](${c.url})` : `- ${c.path}`) + (c.why ? `（${c.why}）` : '')), '');
    }
    if ((job.refMisses || []).length || (job.refBlocked || []).length) {
      refs.push('## 読めなかった指定', '');
      (job.refMisses || []).forEach(x => refs.push(`- ${x}：ソース置き場に見つかりませんでした`));
      (job.refBlocked || []).forEach(x => refs.push(`- ${x}：アクセス制限のため読めませんでした`));
      refs.push('');
    }
    if (job.webRefs && job.webRefs.length) refs.push('## 参考にしたWebページ', '', ...job.webRefs.map(r => `- [${r.title}](${r.url})`), '');
    const markdown = [`# ${job.plan.document_title}`, '', meta, '', job.written.join('\n\n'), '', '---', '', refs.join('\n')].join('\n');

    const f = DriveApp.getFolderById(projectFolders_(project).outputsId).createFile(safeFileName_(job.plan.document_title) + '.md', markdown, 'text/markdown');
    job.outputFileId = f.getId();
    job.fileName = `${fmtDate_(new Date(), 'yyyyMMdd')}_${safeFileName_(job.plan.document_title)}.md`;

    // 保存先フォルダの選択肢（最新のフォルダ一覧を使う）
    if ((project.sources || []).length) {
      const idx = ProjectIndex.refresh(project);
      job.folders = ProjectIndex.folderList(project, idx, 'sources');
      const out = project.sources.filter(l => l.id === project.outputSourceId)[0] || project.sources[0];
      const last = (project.lastDir || {})[out.id];
      const pref = [last, outputDir_(), ''].filter(x => x !== undefined && x !== null);
      let def = null;
      pref.forEach(p => { if (!def) def = job.folders.filter(x => x.l === out.id && x.p === p)[0]; });
      job.placeDefaultKey = def && def.k;
    }

    this.status_(job, '✅ できあがりました。下のメッセージで内容を確認してください。', '✅ 生成完了');
    Slack.uploadText(job.channel, job.threadTs, job.fileName, job.plan.document_title, markdown, '📎 生成したドキュメントです。');
    const ui = SlackUI.result(project, job, markdown);
    job.resultBlocks = ui.blocks;
    job.resultTs = Slack.post(job.channel, job.threadTs, ui).ts;
    job.step = (project.sources || []).length ? 'await_approval' : 'done';
    return false;
  },

  /* ⑥' 承認されたら、選ばれたフォルダへ配置して検索対象にする */
  s_place(project, job) {
    const loc = findLocation_(project, job.target.l);
    if (!loc) throw new Error('保存先の置き場が見つかりません（削除された可能性があります）');
    const markdown = DriveApp.getFileById(job.outputFileId).getBlob().getDataAsString('UTF-8');
    const res = createAdapter_(project, loc).writeFiles([{ path: job.target.path, content: markdown }],
      `[docbot] ${job.plan.document_title} を追加（承認: ${job.approvedBy}）`);
    const url = res[0] && res[0].url;
    Library.add(project, { title: job.plan.document_title, url, l: loc.id, path: job.target.path, where: loc.label }, markdown);
    Audit.log('生成物の配置', project, job.approvedBy, `${Locations.short(loc)} › ${job.target.path}`, '成功',
      (job.usedRules || []).length ? '制限付きフォルダの内容を含む' : '');
    ProjectIndex.invalidate(project.id); // 新しいフォルダを一覧に反映

    const where = `${Locations.short(loc)} › ${job.target.path}`;
    const line = `✅ <@${job.approvedBy}> さんの承認で、ソース置き場に追加しました：` + (url ? `<${url}|${esc_(where)}>` : `\`${esc_(where)}\``) + '\n次回から検索対象になります。';
    Slack.update(job.channel, job.resultTs, SlackUI.resolved(job.resultBlocks, line));
    job.placedUrl = url;
    job.outcome = 'placed';
    job.step = 'done';
    return false;
  },
};

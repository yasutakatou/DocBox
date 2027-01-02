/**
 * 16_Flow.gs
 * 依頼の受け付け方（いきなり文書を作らない）
 *
 *  clarify   … 依頼を読み、種類の違う3つの選択肢（例：ステップ順の手順／事例に書かれた期間と構成／事例の傾向）を作る。
 *              あわせて使うテンプレートを判定し、合うものが無ければ理由を1文で示す。
 *  await_intent … 利用者が選択肢を選ぶ（テンプレートと検索の設定もここで変えられる）
 *  plan → pick → retrieve →（research_notes）
 *  digest    … 集めた資料から簡単な要約を出す。コマンド・手順・引用などは原文のまま載せる
 *  await_doc … 「ドキュメントを生成しますか？」
 *              はい → テンプレートあり：outline → write → finalize ／ なし：research_template（Web事例からテンプレート案）→ …
 */

const FlowSteps = {
  /* 依頼を読んで、3つの選択肢とテンプレートの判定を出す */
  s_clarify(project, job) {
    const idx = ProjectIndex.cached(project) || ProjectIndex.refresh(project);
    const items = (idx.templates && idx.templates.items) || [];
    job.tplItems = tplItemsOf_(idx);
    const vis = Acl.visibleFolders(project, ProjectIndex.folderList(project, idx, 'sources'), job.user, job.channel);
    job.folders = vis.folders;
    job.hiddenFolders = vis.hidden;

    let res = null;
    try {
      const tplLines = items.slice(0, APP.MAX_TEMPLATES).map(t => `- ${t.id}: ${t.label || t.name}${t.description ? '（' + t.description + '）' : ''}　章：${(t.headings || []).slice(0, 10).join('、')}`);
      const folderLines = vis.folders.filter(f => f.p).slice(0, 150).map(f => '- ' + f.p);
      res = LLM.json({
        maxTokens: 1200,
        system: CLARIFY_SYSTEM,
        messages: [{ role: 'user', content: `# 依頼文\n${job.request}\n\n# テンプレート一覧\n${tplLines.join('\n') || '（なし）'}\n\n# ソース置き場のフォルダ\n${folderLines.join('\n') || '（なし）'}` }],
      });
    } catch (e) {
      console.warn('clarify', e);
      job.log = (job.log || []).concat([`⚠️ 選択肢を作れませんでした（${String(e.message).slice(0, 80)}）`]);
    }

    const options = ((res && res.options) || []).filter(o => o && o.label && o.request).slice(0, 3).map((o, i) => ({
      i, label: String(o.label).slice(0, 30), desc: String(o.desc || '').slice(0, 60), request: String(o.request).slice(0, 500),
      kind: o.kind === 'quote' ? 'quote' : 'generate',
    }));
    job.options = options.length ? options : [{ i: 0, label: '依頼文のとおり', desc: '', request: job.request, kind: 'generate' }];

    // テンプレート：Geminiの判定（一覧に無いIDは使わない）。Geminiが使えなかったときは名前の一致で選ぶ
    const tid = res && res.template && res.template.id;
    const picked = items.filter(t => t.id === tid)[0] || (!res ? Templates.rank(items, job.request)[0] : null) || null;
    job.templateId = picked ? picked.id : null;
    job.templateName = picked ? picked.name : '';
    job.templateReason = picked
      ? String((res && res.template && res.template.reason) || '依頼文の言葉がテンプレート名と一致').slice(0, 80)
      : !project.templateStore ? 'テンプレート置き場が未設定のため'
        : !items.length ? 'テンプレート置き場にテンプレートがないため'
          : String((res && res.template && res.template.reason) || '依頼に合うテンプレートが一覧にないため').slice(0, 80);

    job.step = 'await_intent';
    Slack.update(job.channel, job.statusTs, SlackUI.intentSelection(project, job));
    return false;
  },

  /* 集めた資料から簡単な要約を出し、「ドキュメントを生成しますか？」と聞く */
  s_digest(project, job) {
    const kind = (job.intent && job.intent.kind) || 'generate';
    const r = LLM.call({
      maxTokens: 3000,
      system: digestSystem_(project, kind),
      messages: [{
        role: 'user', content: `# 依頼\n${requestText_(job)}\n\n` + (job.webNotes ? `# Web調査メモ\n${job.webNotes.slice(0, 3000)}\n\n` : '') + `# 資料\n${sourcesForPrompt_(job)}`,
      }],
    });
    const summary = extractTag_(r.text, 'summary');
    const body = (extractTag_(r.text, 'body') || r.text).trim().slice(0, 20000);
    job.digest = { summary: summary || body.split('\n').slice(0, 5).join('\n'), body };

    // 短ければ本文をそのまま、長ければ短い要約を出して本文はファイルで添付する
    const inline = body.length <= 1200;
    if (!inline) {
      const refs = (job.context || []).map(c => (c.url ? `- [${c.path}](${c.url})` : `- ${c.path}`) + (c.why ? `（${c.why}）` : '')).join('\n');
      const md = `# 要約：${job.plan.document_title}\n\n> 依頼：${requestText_(job).replace(/\n/g, ' ')}\n\n${body}\n\n---\n\n## 参照した資料\n\n${refs || '（なし）'}\n`;
      try { Slack.uploadText(job.channel, job.threadTs, `要約_${safeFileName_(job.plan.document_title)}.md`, '要約：' + job.plan.document_title, md, '📎 要約の全文です。'); } catch (e) { console.warn(e); }
    }
    const ui = SlackUI.digest(project, job, inline);
    job.digestBlocks = ui.blocks;
    job.digestTs = Slack.post(job.channel, job.threadTs, ui).ts;
    this.status_(job, '💬 要約を出しました。ドキュメントにするかどうかを選んでください。', '✅ 要約を作成');
    job.step = 'await_doc';
    return false;
  },
};

const CLARIFY_SYSTEM = `あなたはドキュメント作成Botの受付担当です。依頼を読み、利用者が望みそうな「出力の種類」が互いに違う選択肢を3つ作り、使うテンプレートを判定して、JSONだけを返してください。

# 選択肢の作り方
- 3つは種類を変える。例：手順をステップ順に示す／資料に書かれた事実（期間・構成・数値）をそのまま抜き出す／事例の傾向や多い少ないをまとめる。
- label は Slack のボタンに出す短い言葉（18字以内）。desc は一言の説明（40字以内）。
- request は、その選択肢を選んだときの具体的な依頼文（元の依頼を補った1〜2文）。
- kind は、資料の原文をそのまま載せるのが適切なもの（コマンド、設定、手順の抜粋、規程や事例の記述の引用）なら "quote"、まとめ・分析・文書の作成が必要なものなら "generate"。

# テンプレートの判定
- 一覧の中に依頼に合うものがあれば、その id。無ければ null。
- reason は判定の理由を1文（40字以内）。合うものが無いときは、なぜ無いのかを具体的に書く（例：一覧は要件定義書と設計書だけで、構築手順の文書がないため）。

{"options":[{"label":"…","desc":"…","request":"…","kind":"quote"}],"template":{"id":null,"reason":"…"}}`;

function digestSystem_(project, kind) {
  return `あなたは「${project.name}」案件の資料係です。依頼に対して、資料から分かることを簡潔に伝えてください。

# 書き方
- コマンド、設定値、コード、手順、規程の文言、事例の記述など「情報そのもの」を求められている部分は、資料の原文を加工せずにそのまま載せる。
  コマンドと設定はコードブロックに入れる。要約・言い換え・補完・並べ替えをしない。必要な部分だけを抜き出す。
- まとめや分析が必要な部分だけ、自分の言葉で短く書く。
- 「重要」と付いた資料（依頼文で指定・Geminiが選択）は必ず確認する。使った場合は出典を付け、関係する記述が無ければ「（資料名）：関係する記述なし」と一言書く。
- 載せる内容には（出典: パス）を付ける。資料に無いことは書かず「【要確認】」とする。
- 見出しは使わず、箇条書きと引用を中心に、全体で1500字程度まで。
${kind === 'quote' ? '- この依頼は「引用・情報提供」です。原文の引用を中心にし、説明は最小限にする。\n' : ''}
出力は次の2つのタグだけ。
<summary>Slackに出す短い要約（3〜5行、250字以内。何が分かったか）</summary>
<body>Markdownの本文（引用を含む）</body>`;
}

/** 依頼の文（選んだ選択肢があればそれを主に、元の依頼も添える） */
function requestText_(job) {
  if (!job.intent || job.intent.request === job.request) return job.request;
  return `${job.intent.request}\n（元の依頼：${job.request}）`;
}

/** Geminiに渡す資料。依頼文で指定・Geminiが選んだ資料は「重要」と付けて先に置く */
function sourcesForPrompt_(job) {
  const ctx = job.context || [];
  if (!ctx.length) return '（関連する資料は見つかりませんでした）';
  return ctx.map(c => `### ${c.path}${c.why ? `（重要：${c.why}）` : ''}\n${c.text}`).join('\n\n');
}

/** 選択画面で変えた設定（テンプレート・検索の設定）をジョブに取り込む */
function applySelectionSettings_(project, job) {
  applyScopeSettings_(project, job);
  const raw = CacheService.getScriptCache().get('tplchoice_' + job.id);
  if (raw === null) return;
  const o = JSON.parse(raw);
  const t = (job.tplItems || []).filter(x => x.id === o.t)[0];
  job.templateId = t ? t.id : null;
  job.templateName = t ? t.name : '';
  job.templateReason = t ? `<@${o.by}> さんが選択` : `テンプレートを使わない（<@${o.by}> さんが選択）`;
}

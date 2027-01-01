/**
 * 15_References.gs
 * 検索の前に「読むべき資料」を選ぶ（Pipeline の pick ステップ）
 *
 *  A. 依頼文で指定されたファイルは必ず読む
 *     - ファイル名・パス（例：`k8s_事例.md`、docs/事例/k8s.md、「k8s構築の事例」）
 *     - GitHub のファイルURL、Google Drive のファイル・ドキュメントのURL
 *     「検索の設定」で選んだフォルダの外でも読む（本人が指定したため）。ただしアクセス制限には従う。
 *     読むのはソース置き場の中のファイルだけ（それ以外のURLは読まない）。
 *  B. ファイル名の一覧を Gemini に見せて、依頼に関係しそうな資料を選ばせる
 *     検索語の文字が一致しない資料（表記の違い、「事例を参考に」などの言い方）も拾えるようにする。
 *     「検索の設定」で選んだフォルダの中から選ぶ。
 *
 * 選んだ資料は retrieve ステップで、キーワード検索の結果より先に Gemini へ渡す。
 */

const REF_LIMITS = {
  PINNED_MAX: 5,          // 依頼文で指定されたファイルを読む最大数
  PICK_MAX: 8,            // Gemini が選ぶ最大数
  LIST_MAX: 1200,         // Gemini に見せるファイル名の最大数
  PINNED_CHAR_CAP: 20000, // 指定されたファイルは長めに渡す
};

/** 依頼文から、ファイルの指定（URL・ファイル名・パス・かぎかっこの名前）を取り出す */
function extractFileRefs_(text) {
  let s = String(text || '');
  const refs = [];
  const add = r => { if (!refs.some(x => x.kind === r.kind && x.value === r.value)) refs.push(r); };

  // URL（Slack の <url|表示名> 形式も）
  const urls = [];
  s = s.replace(/<(https?:\/\/[^>|]+)(?:\|[^>]*)?>/g, (m, u) => { urls.push(u); return ' '; });
  s = s.replace(/https?:\/\/[^\s<>「」『』()（）]+/g, m => { urls.push(m); return ' '; });
  urls.forEach(u => {
    let m;
    if ((m = u.match(/github\.com\/([\w.-]+)\/([\w.-]+?)\/(?:blob|tree|raw)\/[^/]+\/([^?#]+)/))) {
      add({ kind: 'github', owner: m[1].toLowerCase(), repo: m[2].toLowerCase(), value: trimSlashes_(decodeURIComponent(m[3])), label: u, strict: true });
    } else if ((m = u.match(/\/(?:file|document|spreadsheets|presentation)\/d\/([\w-]{20,})/)) || (m = u.match(/[?&]id=([\w-]{20,})/))) {
      add({ kind: 'drive', value: m[1], label: u, strict: true });
    }
  });

  // 拡張子の付いたファイル名・パス（`…` で囲まれていてもよい）
  const exts = APP.TEXT_EXT.join('|');
  const re = new RegExp('([^\\s<>「」『』"\'`（）()【】、，,。:：|]+\\.(?:' + exts + '))(?![A-Za-z0-9])', 'gi');
  (s.match(re) || []).forEach(t => add({ kind: 'name', value: t.replace(/\\/g, '/').replace(/^\.?\//, '').toLowerCase(), label: t, strict: true }));

  // かぎかっこ・バッククォートで囲まれた名前（拡張子なし。Googleドキュメントや「事例集」など）
  (s.match(/[「『`"]([^」』`"\n]{2,80})[」』`"]/g) || []).forEach(q => {
    const v = q.slice(1, -1).trim().replace(/\\/g, '/').toLowerCase();
    if (v && !refs.some(r => r.value === v)) add({ kind: 'name', value: v, label: v, strict: false });
  });
  return refs;
}

/** 1つの指定に当たるファイル */
function fileMatchesRef_(ref, lid, loc, f) {
  if (ref.kind === 'drive') return loc.type === 'drive' && f.id === ref.value;
  if (ref.kind === 'github') {
    if (loc.type !== 'github' || String(loc.conf.owner).toLowerCase() !== ref.owner || String(loc.conf.repo).toLowerCase() !== ref.repo) return false;
    const base = trimSlashes_(loc.conf.basePath);
    const full = base ? base + '/' + f.path : f.path;
    return full === ref.value;
  }
  const p = String(f.path).toLowerCase();
  const b = basename_(p);
  if (p === ref.value || p.slice(-(ref.value.length + 1)) === '/' + ref.value || b === ref.value || stripExt_(b) === ref.value) return true;
  // 日本語の文では前の語とつながって取り出されることがある（例：「事例のk8s.md」）。末尾がファイル名と一致し、その前が英数字でなければ同じとみなす
  if (ref.strict && extOf_(b) && ref.value.length > b.length && ref.value.slice(-b.length) === b) {
    const pre = ref.value.charAt(ref.value.length - b.length - 1);
    return !/[a-z0-9_.-]/.test(pre);
  }
  return false;
}

/**
 * 依頼文の指定をソース置き場のファイルに当てる
 * @param lists [{loc, files}]
 * @param allow (lid, path) => 真偽   アクセス制限
 * @return {{pinned:Array, misses:Array<string>, blocked:Array<string>}}
 */
function matchFileRefs_(refs, lists, allow) {
  const pinned = [], misses = [], blocked = [];
  refs.forEach(ref => {
    const hits = [];
    lists.forEach(x => x.files.forEach(f => { if (fileMatchesRef_(ref, x.loc.id, x.loc, f)) hits.push({ loc: x.loc, f }); }));
    if (!hits.length) { if (ref.strict) misses.push(ref.label); return; }
    // 同じ名前が複数あるときは、浅い場所のものから3件まで
    hits.sort((a, b) => a.f.path.split('/').length - b.f.path.split('/').length || a.f.path.localeCompare(b.f.path));
    hits.slice(0, 3).forEach(h => {
      if (!allow(h.loc.id, h.f.path)) { blocked.push(`${h.loc.label} › ${h.f.path}`); return; }
      if (pinned.length >= REF_LIMITS.PINNED_MAX || pinned.some(p => p.lid === h.loc.id && p.path === h.f.path)) return;
      pinned.push({ lid: h.loc.id, path: h.f.path, id: h.f.id || '', mime: h.f.mime || '', url: h.f.url || '', why: '依頼文で指定' });
    });
  });
  return { pinned, misses, blocked };
}

/** 資料として読めるファイルか（テキスト系か、Googleドキュメント） */
function isReadableSource_(f) {
  return (isTextPath_(f.path) || f.mime === 'application/vnd.google-apps.document') && !f.path.split('/').some(seg => /^\./.test(seg)) && !(f.size > 1000000);
}

/** B：ファイル名の一覧から、依頼に関係しそうな資料を Gemini に選ばせる */
function pickFilesWithLLM_(job, cands) {
  if (!cands.length) return [];
  let shown = cands;
  if (cands.length > REF_LIMITS.LIST_MAX) {
    // 多すぎるときは、検索語と名前が近いものと、浅い階層のものを優先して見せる
    const kws = normKeywords_((job.plan.search_keywords || []).concat([job.plan.focus || '']));
    shown = cands.map(c => ({ c, s: scoreDoc_(c.f.path, '', kws) * 10 - c.f.path.split('/').length }))
      .sort((a, b) => b.s - a.s).slice(0, REF_LIMITS.LIST_MAX).map(x => x.c);
  }
  const lines = shown.map((c, i) => `${i}: [${c.loc.label}] ${c.f.path}`);
  const res = LLM.json({
    maxTokens: 800,
    system: `あなたは資料係です。依頼に沿った文書を書くために読むべき資料を、ファイル一覧から最大${REF_LIMITS.PICK_MAX}件選び、JSONだけを返してください。
- ファイル名とフォルダ名から判断する。表記の違い（k8s と Kubernetes、構築とセットアップ など）も考える。
- 依頼文で「事例」「参考」「〇〇を見て」などと触れている資料があれば、必ず選ぶ。
- テンプレートや文書の書き方そのものではなく、内容の根拠になる資料を選ぶ。
- 関係する資料が無ければ空にする。
{"picks":[{"n": 一覧の番号, "reason": "短い理由"}]}`,
    messages: [{
      role: 'user', content: `# 依頼文\n${job.request}\n\n# 文書の表題\n${job.plan.document_title}\n` +
        (job.plan.focus ? `\n# 絞り込み\n${job.plan.focus}\n` : '') + `\n# ファイル一覧（${shown.length}件${cands.length > shown.length ? `／全${cands.length}件から抜粋` : ''}）\n${lines.join('\n')}`,
    }],
  });
  const out = [];
  (res.picks || []).forEach(p => {
    const c = shown[Number(p.n)];
    if (!c || out.length >= REF_LIMITS.PICK_MAX || out.some(o => o.lid === c.loc.id && o.path === c.f.path)) return;
    out.push({ lid: c.loc.id, path: c.f.path, id: c.f.id || '', mime: c.f.mime || '', url: c.f.url || '', why: 'Geminiが選択', reason: String(p.reason || '').slice(0, 80) });
  });
  return out;
}

/* ───────── パイプラインのステップ（Pipeline.step から呼ばれる。this は Pipeline） ───────── */
const RefSteps = {
  /* ①' 読むべき資料を選ぶ（A：依頼文で指定されたもの、B：Geminiが一覧から選んだもの） */
  s_pick(project, job) {
    const allow = Acl.readPredicate(project, job.selectedBy || job.user, job.channel);
    const scope = job.scope || [];
    const lists = [];
    const warnings = [];
    (project.sources || []).forEach(loc => {
      try {
        const files = createAdapter_(project, loc).listFiles('', { maxDepth: 6 }).filter(isReadableSource_);
        lists.push({ loc, files });
      } catch (e) {
        console.warn('list for pick', loc.id, e);
        warnings.push(`${loc.label}: ${String(e.message).slice(0, 120)}`);
      }
    });

    // A：依頼文で指定されたファイル（検索範囲の外でも読む。アクセス制限には従う）
    const refs = extractFileRefs_(job.request);
    const m = matchFileRefs_(refs, lists, allow);

    // B：検索範囲の中のファイル名を Gemini に見せて選ばせる
    const cands = [];
    lists.forEach(x => x.files.forEach(f => { if (inScope_(scope, x.loc.id, f.path) && allow(x.loc.id, f.path)) cands.push({ loc: x.loc, f }); }));
    let picks = [];
    try { picks = pickFilesWithLLM_(job, cands); } catch (e) { console.warn('pick with llm', e); warnings.push('Geminiによる資料選びに失敗：' + String(e.message).slice(0, 120)); }
    picks = picks.filter(p => !m.pinned.some(x => x.lid === p.lid && x.path === p.path));

    job.picked = m.pinned.concat(picks);
    job.refMisses = m.misses;
    job.refBlocked = m.blocked;
    job.pickWarnings = warnings;
    const notes = [];
    if (m.pinned.length) notes.push(`指定 ${m.pinned.length}件`);
    if (picks.length) notes.push(`Geminiが選択 ${picks.length}件`);
    let line = `✅ 資料を選択：${notes.join('・') || 'なし'}`;
    if (m.misses.length) line += `　⚠️ 見つからない指定：${m.misses.slice(0, 3).join('、')}`;
    if (m.blocked.length) line += `　🔒 アクセス制限で読めない指定：${m.blocked.length}件`;
    this.status_(job, '🔎 ソース置き場を検索しています…', line);
    job.step = 'retrieve';
    return true;
  },
};

/** 選んだ資料を読む（retrieve ステップから呼ぶ） */
function readPickedFiles_(project, job) {
  const out = [];
  const byLoc = {};
  (job.picked || []).forEach(p => { (byLoc[p.lid] = byLoc[p.lid] || []).push(p); });
  Object.keys(byLoc).forEach(lid => {
    const loc = findLocation_(project, lid);
    if (!loc) return;
    try {
      const ad = createAdapter_(project, loc);
      const items = byLoc[lid];
      const texts = ad.readEntries(items.map(p => ({ path: p.path, id: p.id, mime: p.mime })));
      items.forEach((p, i) => {
        if (!texts[i]) return;
        out.push({ lid, rel: p.path, path: `${loc.label} › ${p.path}`, url: p.url || (ad.webUrl ? ad.webUrl(p.path) : ''), text: texts[i], why: p.why });
      });
    } catch (e) { console.warn('read picked', lid, e); }
  });
  return out;
}

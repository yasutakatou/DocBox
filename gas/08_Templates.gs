/**
 * 08_Templates.gs
 * テンプレートと「案件の索引」（テンプレート一覧・フォルダ一覧のキャッシュ）
 *
 * ── テンプレートの形式（すべて Markdown）──
 *  文書そのものの雛形ではなく、その種類の文書の「特徴」を抜き出したもの。
 *
 *   ---
 *   name: 非機能要件定義書
 *   description: 可用性・性能・運用・移行・セキュリティを検証できる値で定義する文書
 *   aliases: 非機能要件, NFR
 *   ---
 *   # 非機能要件定義書
 *
 *   ## 文書の特徴
 *   - 目的 / 読み手 / 粒度 / 文体 / 図表の使い方 / 参考にする基準 など
 *
 *   ## 章構成
 *   ### 1. 概要
 *   この章に書くこと・必要な観点・表の形
 *   ### 2. 可用性
 *   …
 *
 *   ## チェックリスト
 *   - 完成前に確かめること
 *
 *  「## 章構成」が無いテンプレートは、「## 」見出しをそのまま章として扱う。
 *  テンプレート置き場の直下に `_rules.md` を置くと、全テンプレート共通の書き方として使う。
 *  テンプレート置き場の直下に `_folders.md` を置くと、ZIPの振り分け先のフォルダ構成として使う（13_Zip.gs）。
 *  `_` や `.` で始まるファイル・フォルダ、README.md は一覧に出さない。
 */

const CORE_RULES = `- 読み手は発注者・開発者・運用者。専門用語は初出で一言説明する。
- 1文は60字程度までを目安にし、文末を章内でそろえる。
- 数値は単位と測定条件を書く（例：ピーク時100リクエスト/秒、応答3秒以内（95パーセンタイル））。
- 要件・項目には識別子を振る（例：FR-001、NFR-AV-001）。
- ソースから確認できない事項は想像で埋めず「【要確認】」と書き、誰に何を確認するかを添える。
- 既存の仕組み（コード・設定・既存文書）に基づく記述には出典を付ける。
- 「など」「適宜」「十分な」のような曖昧語を避け、判定できる基準にする。`;

const Templates = {
  /* ───────── 形式の読み書き ───────── */
  parse(md) {
    const fm = parseFrontMatter_(md);
    const body = fm.body;
    const h1 = (body.match(/^#\s+(.+)$/m) || [])[1] || '';
    const secs = splitByHeading_(body, 2);
    const find = re => secs.filter(s => re.test(cleanHeading_(s.title)))[0] || null;
    const feat = find(/^(文書の特徴|特徴)$/);
    const chap = find(/^(章構成|構成|目次)$/);
    const check = find(/^(チェックリスト|チェック項目|確認事項)$/);
    let chapters = chap ? splitByHeading_(chap.body, 3) : [];
    if (!chapters.length) chapters = secs.filter(s => s !== feat && s !== check && s !== chap);
    chapters = chapters.map(c => ({ title: c.title.trim(), body: c.body.trim().slice(0, 3000) }));
    if (!chapters.length && body.trim()) chapters = [{ title: '本文', body: body.trim().slice(0, 3000) }];
    return {
      name: fm.meta.name || h1.trim(),
      description: fm.meta.description || '',
      aliases: String(fm.meta.aliases || '').replace(/^\[|\]$/g, '').split(/[,、，]/).map(s => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean),
      features: feat ? feat.body.trim() : '',
      checklist: check ? check.body.trim() : '',
      chapters,
    };
  },

  /** 標準の形に組み立て直す */
  compose(t) {
    const lines = ['---', `name: ${t.name}`];
    if (t.description) lines.push(`description: ${String(t.description).replace(/\n/g, ' ')}`);
    if (t.aliases && t.aliases.length) lines.push(`aliases: ${t.aliases.join(', ')}`);
    if (t.created) lines.push(`created: ${t.created}`);
    lines.push('---', '', `# ${t.name}`, '', '## 文書の特徴', '', t.features || '- （未記入）', '', '## 章構成', '');
    t.chapters.forEach(c => lines.push(`### ${c.title}`, c.body || '', ''));
    lines.push('## チェックリスト', '', t.checklist || '- （未記入）', '');
    if (t.references && t.references.length) {
      lines.push('<!-- 参考にした公開事例', ...t.references.map(r => `- ${r.title}: ${r.url}`), '-->', '');
    }
    return lines.join('\n');
  },

  /* ───────── 一覧と選択 ───────── */
  /** テンプレート置き場を読み、一覧を作る（ProjectIndex から呼ぶ） */
  build(project) {
    const ad = createAdapter_(project, project.templateStore);
    const files = ad.listFiles('', { maxDepth: APP.FOLDER_DEPTH + 1 });
    const md = files.filter(f => /\.(md|markdown)$/i.test(f.path));
    const hidden = p => p.split('/').some(seg => /^[_.]/.test(seg)) || /^readme\.md$/i.test(basename_(p));
    const rulesFile = md.filter(f => /^_(rules|共通ルール|書き方)\.md$/i.test(f.path))[0] || null;
    const foldersFile = md.filter(f => /^_folders\.md$/i.test(f.path))[0] || null; // ZIPの振り分け先のフォルダ構成
    const tpls = md.filter(f => !hidden(f.path)).slice(0, APP.MAX_TEMPLATES);
    const extras = (rulesFile ? [rulesFile] : []).concat(foldersFile ? [foldersFile] : []);
    const contents = ad.readEntries(tpls.concat(extras));
    const extraText = f => (f ? String(contents[tpls.length + extras.indexOf(f)] || '') : '');
    const items = tpls.map((f, i) => {
      const t = this.parse(contents[i] || '');
      const name = t.name || stripExt_(basename_(f.path));
      const dir = dirname_(f.path);
      return {
        id: md5Hex_(f.path, 10), path: f.path, url: f.url || '', name, label: (dir ? dir + ' / ' : '') + name,
        description: (t.description || '').slice(0, 120), aliases: t.aliases.slice(0, 8),
        headings: t.chapters.map(c => cleanHeading_(c.title)).slice(0, 20),
      };
    }).sort((a, b) => a.label.localeCompare(b.label, 'ja'));
    return {
      items, folders: ad.listFolders(APP.FOLDER_DEPTH).filter(p => !hidden(p)).slice(0, APP.MAX_FOLDERS_PER_LOC),
      paths: md.map(f => f.path), rules: extraText(rulesFile).slice(0, 6000), folderTree: extraText(foldersFile).slice(0, 8000),
    };
  },

  /** 依頼文に合うテンプレート（おすすめ順）。LLMを使わないので即答できる */
  rank(items, request) {
    const req = normText_(request);
    return items.map(t => {
      let s = 0;
      [t.name].concat(t.aliases || []).map(normText_).filter(n => n.length >= 2).forEach(n => { if (req.indexOf(n) >= 0) s += 10 + Math.min(n.length, 10); });
      const nb = bigrams_(normText_(t.name));
      if (nb.length) s += 8 * nb.filter(b => req.indexOf(b) >= 0).length / nb.length;
      (t.headings || []).forEach(h => { const k = normText_(h); if (k.length >= 2 && req.indexOf(k) >= 0) s += 3; });
      return { t, s };
    }).filter(x => x.s >= 6).sort((a, b) => b.s - a.s).map(x => x.t);
  },

  /** 選ばれたテンプレートの中身 */
  load(project, templateId) {
    const idx = ProjectIndex.cached(project) || ProjectIndex.refresh(project);
    const item = idx.templates && idx.templates.items.filter(t => t.id === templateId)[0];
    if (!item) throw new Error('テンプレートが見つかりません。テンプレート置き場から消された可能性があります。');
    const raw = createAdapter_(project, project.templateStore).readFile(item.path);
    if (raw === null) throw new Error('テンプレートを読めませんでした: ' + item.path);
    return { item, parsed: this.parse(raw), rules: idx.templates.rules || '' };
  },

  /** 共通の書き方（テンプレート置き場の _rules.md があればそれも） */
  rules(project) {
    const idx = ProjectIndex.cached(project);
    const extra = idx && idx.templates && idx.templates.rules;
    return CORE_RULES + (extra ? '\n\n# この案件の共通ルール\n' + parseFrontMatter_(extra).body : '');
  },

  /** Web事例から作ったテンプレートを、選ばれたフォルダへ保存 */
  saveNew(project, job) {
    const t = this.parse(job.newTemplate.markdown);
    t.name = job.newTemplate.name;
    t.created = `${fmtDate_(new Date(), 'yyyy-MM-dd')} Webの公開事例から作成（案件：${project.name}）`;
    t.references = (job.webRefs || []).slice(0, 10);
    const content = this.compose(t);
    const res = createAdapter_(project, project.templateStore).writeFiles([{ path: job.tplTarget.path, content }],
      `[docbot] テンプレート追加: ${t.name}`);
    ProjectIndex.invalidate(project.id);
    return res[0];
  },

  /** サンプルテンプレートを書き込む（同じパスのファイルがあれば上書きしない） */
  writeSamples(project) {
    const idx = ProjectIndex.refresh(project);
    const exists = (idx.templates && idx.templates.paths) || [];
    const files = sampleTemplates_().filter(f => exists.indexOf(f.path) < 0);
    if (files.length) createAdapter_(project, project.templateStore).writeFiles(files, '[docbot] サンプルテンプレートを追加');
    ProjectIndex.invalidate(project.id);
    return files.length;
  },
};

/* ───────── 案件の索引（テンプレート一覧・フォルダ一覧）のキャッシュ ───────── */
const ProjectIndex = {
  key_(pid) { return 'idx_' + pid; },
  sig_(project) { return allLocations_(project).map(l => l.id).join(',') + '|' + (project.templateStore ? project.templateStore.id : ''); },

  cached(project) {
    const raw = CacheService.getScriptCache().get(this.key_(project.id));
    if (!raw) return null;
    const idx = JSON.parse(raw);
    return idx.sig === this.sig_(project) ? idx : null; // 置き場の構成が変わっていたら使わない
  },
  isFresh(project) {
    const idx = this.cached(project);
    return !!idx && Date.now() - idx.at < APP.CATALOG_REFRESH_SEC * 1000;
  },
  invalidate(pid) { CacheService.getScriptCache().remove(this.key_(pid)); },

  refresh(project) {
    const idx = { at: Date.now(), sig: this.sig_(project), sources: {}, templates: null };
    (project.sources || []).forEach(loc => {
      try { idx.sources[loc.id] = { folders: pickFolders_(createAdapter_(project, loc).listFolders(APP.FOLDER_DEPTH)) }; } catch (e) { idx.sources[loc.id] = { folders: [], error: e.message }; }
    });
    if (project.templateStore) {
      try { idx.templates = Templates.build(project); } catch (e) { idx.templates = { items: [], folders: [], paths: [], rules: '', error: e.message }; }
    }
    let raw = JSON.stringify(idx);
    if (raw.length > 95000 && idx.templates) { idx.templates.items.forEach(t => { t.headings = t.headings.slice(0, 5); t.description = ''; }); raw = JSON.stringify(idx); }
    if (raw.length <= 99000) CacheService.getScriptCache().put(this.key_(project.id), raw, APP.CATALOG_TTL_SEC);

    // ホームタブに出す件数を記録（変わったときだけ書き込む）
    const n = idx.templates ? idx.templates.items.length : undefined;
    if (project.templateStore && n !== undefined && project.templateStore.count !== n) {
      try { Registry.update(project.id, p => { if (p.templateStore) p.templateStore.count = n; }); } catch (e) { console.warn(e); }
    }
    return idx;
  },

  /** フォルダの選択肢 [{k, l, p}]。which: 'sources'（検索・生成物の保存先）| 'template'（テンプレートの保存先） */
  folderList(project, idx, which) {
    const out = [];
    const add = (lid, paths) => [''].concat(paths || []).forEach(p => out.push({ k: folderKey_(lid, p), l: lid, p }));
    if (which === 'template') {
      if (project.templateStore && idx.templates) add(project.templateStore.id, idx.templates.folders);
    } else {
      (project.sources || []).forEach(l => add(l.id, (idx.sources[l.id] || {}).folders));
    }
    return out;
  },
};

/** 浅い階層を優先して上限まで選び、ツリー順に並べる */
function pickFolders_(paths) {
  return paths.slice()
    .sort((a, b) => (a.split('/').length - b.split('/').length) || a.localeCompare(b))
    .slice(0, APP.MAX_FOLDERS_PER_LOC)
    .sort((a, b) => a.localeCompare(b));
}

/** 見出しの番号・記号を除いた比較用の文字列 */
function cleanHeading_(h) {
  return String(h || '').replace(/^#+\s*/, '').replace(/^(第?[0-9０-９]+(\.[0-9０-９]+)*[章節.．)）]?|[A-Za-z][.)])\s*/, '').trim();
}

/** 指定レベルの見出し（## なら 2）で区切る。コードブロック内は無視 */
function splitByHeading_(text, level) {
  const re = new RegExp('^#{' + level + '}(?!#)\\s+(.+)$');
  const out = [];
  let cur = null, fence = false;
  String(text || '').split('\n').forEach(line => {
    if (/^\s*```/.test(line)) fence = !fence;
    const m = !fence && line.match(re);
    if (m) { cur = { title: m[1].trim(), body: '' }; out.push(cur); } else if (cur) cur.body += line + '\n';
  });
  return out;
}

function normText_(s) { return String(s || '').toLowerCase().replace(/[\s\u3000「」『』（）()\[\]【】・,，、。.．:：\-_/]/g, ''); }
function bigrams_(s) { const out = []; for (let i = 0; i < s.length - 1; i++) out.push(s.slice(i, i + 2)); return out; }

/* ───────── サンプル ───────── */
/** サンプルテンプレート（関数にしておき、他のファイルの定義は実行時に読む。ファイルの読み込み順に左右されないように） */
function sampleTemplates_() {
  return [
  {
    path: '_folders.md',
    content: '# ZIPの振り分け先のフォルダ構成\n\nDocBotはZIPを受け取ると、Geminiが下のフォルダ構成のどこに置くかを判定します。フォルダ名の後ろの「# 説明」も判定に使います。\n\n```\n' + DEFAULT_FOLDER_TREE + '\n```\n\n## 振り分けのルール\n\n<!-- この見出しの下に書いた文章は、そのままGeminiに伝わります。例：\n- 見積書・契約書は 01_docs/requirements に置く\n- 画面キャプチャは 03_tests/results に置く\n-->\n',
  },
  {
    path: '_rules.md',
    content: `# 共通ルール（この案件のすべての文書に適用）

- 社内の用語集に合わせる。初出の略語は正式名称を併記する。
- 日付は YYYY-MM-DD、金額は税抜で書き、単位を付ける。
- 決まっていないことは「【要確認】」と書き、確認相手と期限を添える。
`,
  },
  {
    path: '要件定義書.md',
    content: `---
name: 要件定義書
description: システム化の目的・範囲・業務要件・機能要件・非機能要件・制約をまとめる上流工程の文書
aliases: 要件定義, RD, 要求定義書
---
# 要件定義書

## 文書の特徴
- 目的：発注者と開発者が「何を作るか・作らないか」を合意し、以降の設計・見積り・テストの基準にする
- 読み手：発注者（業務部門・情報システム部門）、開発チーム、運用チーム
- 粒度：機能は「誰が・何をして・何が得られるか」が分かる単位。画面項目やテーブル定義までは書かない
- 文体：常体（〜する）。要件は1項目1文で、識別子（FR-xxx）と優先度（Must/Should/Could）を付ける
- 図表：範囲は表、業務の流れは As-Is / To-Be の対比、機能は一覧表
- よくある抜け：対象外（スコープアウト）、外部連携の頻度、未決事項の担当と期限

## 章構成
### 1. はじめに
文書の目的、対象読者、用語集（略語・業務用語）。
### 2. システム化の背景と目的
現状の課題と、システム化で達成したいこと。定量目標があれば数値で。
### 3. システム化の範囲
対象業務・対象組織・対象外。外部システムとの関係の概要。
| 区分 | 対象 | 備考 |
| --- | --- | --- |
### 4. 業務要件
現行業務（As-Is）と新業務（To-Be）の要点、業務ごとの要件。
### 5. 機能要件
| ID | 機能名 | 概要 | 主な利用者 | 優先度 |
| --- | --- | --- | --- | --- |
### 6. 非機能要件
可用性・性能・運用保守・移行・セキュリティ・環境の要点。詳細は非機能要件定義書を参照。
### 7. 外部インターフェース
連携先、方式（API/ファイル/DB）、頻度、データ項目の概要。
### 8. 制約条件・前提条件
予算、期限、必須の技術・製品、法令や社内規程。
### 9. 未決事項・リスク
| 事項 | 担当 | 期限 | 影響・対策 |
| --- | --- | --- | --- |

## チェックリスト
- 対象外を明記したか
- 機能要件ごとに識別子と優先度があるか
- 外部連携の相手・方式・頻度が書かれているか
- 未決事項に担当と期限があるか
`,
  },
  {
    path: '非機能要件定義書.md',
    content: `---
name: 非機能要件定義書
description: 可用性・性能・運用保守・移行・セキュリティ・環境を、検証できる値で定義する文書
aliases: 非機能要件, NFR, 非機能要求
---
# 非機能要件定義書

## 文書の特徴
- 目的：品質の目標値を、テストや運用で確かめられる形で決める
- 読み手：発注者、アーキテクト、インフラ・運用担当、テスト担当
- 基準：IPA「非機能要求グレード」の大項目（可用性・性能拡張性・運用保守性・移行性・セキュリティ・システム環境）に沿う
- 粒度：1項目ごとに「要求値」と「根拠」を表で書く。値が決まらない項目はレベルの選択肢を示して【要確認】
- 書き方：「速い」ではなく「主要画面の応答2秒以内（95パーセンタイル）」のように測定条件ごと書く
- 識別子：NFR-<略号>-<連番>（AV=可用性、PE=性能、OP=運用、MI=移行、SE=セキュリティ、EN=環境）
- 根拠になりやすい資料：Terraform・Kubernetesマニフェスト・docker-compose、監視設定、CI設定、SLA

## 章構成
### 1. 概要
本書の目的、対象システム、参照した基準。
### 2. 可用性
稼働時間、目標稼働率、計画停止、RTO・RPO、冗長化方針。
| ID | 項目 | 要求値 | 根拠・備考 |
| --- | --- | --- | --- |
### 3. 性能・拡張性
利用者数、同時アクセス数、データ量と増加見込み、応答時間、バッチ処理時間。
### 4. 運用・保守性
運用時間帯、監視項目、バックアップ（対象・頻度・保管期間）、保守体制、ログ保管期間。
### 5. 移行性
移行対象データ、方式、期間、並行稼働の有無、切替時の停止許容時間。
### 6. セキュリティ
認証・認可、通信と保存データの暗号化、脆弱性対策、監査ログ、準拠する規程。
### 7. システム環境
稼働環境、対応ブラウザ・端末、主なミドルウェア・製品の制約。
### 8. 未決事項
決まっていない値、確認相手、期限。

## チェックリスト
- すべての要求値に単位と測定条件があるか
- 現状値を読み取った項目に出典があるか
- RTO・RPO とバックアップ方針が矛盾していないか
`,
  },
  {
    path: '基本設計書.md',
    content: `---
name: 基本設計書
description: 要件を満たすシステムの全体構成・画面・帳票・データ・外部連携・処理方式を決める文書
aliases: 基本設計, 外部設計, 外部設計書
---
# 基本設計書

## 文書の特徴
- 目的：要件定義書の各要件を「どう実現するか」の外から見える形で決め、詳細設計・開発・テストの入力にする
- 読み手：開発チーム、テスト担当、発注者（画面・帳票の確認者）
- 粒度：画面・帳票・API・テーブルの一覧と主要項目まで。内部ロジックは詳細設計に回す
- 対応関係：各設計項目に、元になった要件ID（FR-xxx / NFR-xxx）を書く
- 図表：システム構成図、画面遷移、ER図の概要はMermaidで書いてよい
- よくある抜け：エラー時の画面表示、権限ごとの表示差、外部連携の異常系

## 章構成
### 1. 概要
対象範囲、前提とする要件定義書の版、用語。
### 2. システム構成
構成要素、配置（クラウド/オンプレミス）、主要な製品とバージョン。
### 3. 画面設計
| 画面ID | 画面名 | 概要 | 利用者・権限 | 対応要件 |
| --- | --- | --- | --- | --- |
画面遷移の概要。
### 4. 帳票・出力設計
帳票・ファイル出力の一覧、出力タイミング、形式。
### 5. データ設計
主要なテーブル（エンティティ）と関係、保持期間。
### 6. 外部インターフェース設計
連携ごとの方式、タイミング、データ項目、異常時の扱い。
### 7. 処理方式
オンライン・バッチの処理方式、排他制御、エラー処理、ログ出力の方針。
### 8. セキュリティ設計
認証・認可の方式、権限の一覧、個人情報の扱い。

## チェックリスト
- すべての機能要件がいずれかの設計項目に対応しているか
- 異常系（入力エラー・連携失敗・タイムアウト）の扱いが書かれているか
- 権限ごとの画面・操作の違いが書かれているか
`,
  },
  ];
}

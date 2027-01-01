/**
 * 00_Config.gs
 * 設定・保存領域・HTTP・テキスト処理の共通部品
 *
 * ── スクリプト プロパティ（プロジェクトの設定 > スクリプト プロパティ）──
 *  必須（3つだけ）
 *   SLACK_BOT_TOKEN           Slackアプリの Bot User OAuth Token（xoxb-…）
 *   SLACK_VERIFICATION_TOKEN  Slackアプリの Verification Token（Basic Information > App Credentials）
 *   GEMINI_API_KEY            Gemini API キー（Google AI Studio で発行）
 *                             ※ APIキーの代わりに Vertex AI を使う場合は VERTEX_PROJECT_ID を設定（07_LLM.gs 参照）
 *
 *  任意：置き場（GitHub / Google Drive）の既定の認証情報
 *   GITHUB_TOKEN              GitHub の Fine-grained PAT（Contents 読み書き）。設定しておくとSlackではURLを貼るだけで済む
 *   ※ Google Drive は認証情報不要（このGASをデプロイしたGoogleアカウントの権限で読み書き）
 *
 *  任意：その他
 *   ADMIN_USER_IDS            管理者の Slack ユーザーID（カンマ区切り）。案件・アクセス制限の登録や削除ができ、
 *                             アクセス制限のかかったフォルダもすべて使える。未設定なら全員が登録・削除できる（アクセス制限を使うなら必ず設定）
 *   SLACK_TEAM_ID             受け付けるワークスペースID（T…）。設定すると他ワークスペースからの要求を拒否
 *   GEMINI_MODEL              既定 gemini-flash-latest（例: gemini-2.5-pro に固定してもよい）
 *   VERTEX_PROJECT_ID / VERTEX_LOCATION   Vertex AI 経由で呼ぶ場合（VERTEX_LOCATION の既定は global）
 *   OUTPUT_DIR                保存先フォルダの初期選択（そのフォルダがあれば選ばれた状態で開く）。既定 docbot
 *   ZIP_MAX_MB                受け付けるZIPの大きさの上限（MB）。既定 10
 *   ZIP_MAX_FILES             ZIPの中のファイル数の上限。既定 300
 *   AUDIT_SHEET_ID            監査ログを書くスプレッドシートのID。未指定なら作業用フォルダに自動作成
 *   ACL_SHEET_ID              アクセス制限の表（スプレッドシート）のID。未指定なら作業用フォルダに自動作成
 *   ROOT_FOLDER_ID            作業用Driveフォルダ。未指定なら自動作成
 */

const APP = {
  NAME: 'DocBot',
  VERSION: '2027-01-01f',               // どの版のコードが動いているかの目印（WebアプリのURLを開くと表示される）
  DEFAULT_MODEL: 'gemini-flash-latest',
  THINKING_TOKEN_ALLOWANCE: 8192,       // 思考トークンの分だけ出力上限を上乗せする
  WORKER_BUDGET_MS: 4.5 * 60 * 1000,   // GASの6分制限に余裕を持たせる
  SOURCE_CHAR_BUDGET: 60000,            // LLMへ渡すソース抜粋の総文字数
  PER_DOC_CHAR_CAP: 8000,
  DEFAULT_OUTPUT_DIR: 'docbot',
  CATALOG_TTL_SEC: 3600,                // テンプレート一覧のキャッシュ保持時間
  CATALOG_REFRESH_SEC: 600,             // これより古ければウォッチドッグが読み直す
  MAX_TEMPLATES: 60,
  FOLDER_DEPTH: 3,                      // フォルダの選択肢に出す深さ
  MAX_FOLDERS_PER_LOC: 150,
  MAX_SELECT_OPTIONS: 100,              // Slackの選択メニューの上限
  STEP_BUDGET_MS: 150 * 1000,           // 1ステップで使う時間の目安（超えたら次の実行で続きから）
  ZIP_MAX_MB: 10,                       // GASのメモリ上限を考えた既定値
  ZIP_MAX_FILES: 300,
  ZIP_MAX_TOTAL_MB: 60,                 // 展開後の合計（ZIP爆弾よけ）
  TEXT_EXT: ['md', 'markdown', 'txt', 'rst', 'adoc', 'json', 'yaml', 'yml', 'xml', 'csv', 'sql',
    'js', 'ts', 'tsx', 'jsx', 'gs', 'py', 'java', 'kt', 'go', 'rb', 'php', 'cs', 'swift', 'rs',
    'c', 'h', 'cpp', 'hpp', 'scala', 'sh', 'tf', 'proto', 'graphql', 'html', 'css', 'scss', 'vue', 'toml', 'ini', 'properties'],
};

/* ───────── 保存領域 ───────── */
/** 人が入力する設定（スクリプト プロパティ）。コードからは書き込まない */
const Props = {
  store_() { return PropertiesService.getScriptProperties(); },
  get(key, def) { const v = this.store_().getProperty(key); return v === null || v === '' ? (def === undefined ? null : def) : v; },
  must(key) { const v = this.get(key); if (!v) throw new Error(`スクリプトプロパティ ${key} が未設定です`); return v; },
  set(key, val) { this.store_().setProperty(key, String(val)); },
  del(key) { this.store_().deleteProperty(key); },
  getJson(key) { const v = this.get(key); return v ? JSON.parse(v) : null; },
  setJson(key, obj) { this.set(key, JSON.stringify(obj)); },
  keys() { return this.store_().getKeys(); },
};

/**
 * コードが読み書きするデータ（案件・認証情報・キュー）。
 * ユーザープロパティはエディタの画面に出ないため、画面からの上書き事故が起きない。
 * Webアプリ（自分として実行）とトリガーはどちらもデプロイしたユーザーとして動くので同じ領域を共有する。
 */
const Store = Object.assign({}, Props, {
  store_() { return PropertiesService.getUserProperties(); },
  must(key) { const v = this.get(key); if (!v) throw new Error(`内部データ ${key} がありません`); return v; },
});

function withLock_(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try { return fn(); } finally { lock.releaseLock(); }
}

function isAdmin_(userId) {
  const list = String(Props.get('ADMIN_USER_IDS', '')).split(/[\s,]+/).filter(Boolean);
  return !list.length || list.indexOf(userId) >= 0;
}

function outputDir_() { return trimSlashes_(Props.get('OUTPUT_DIR', APP.DEFAULT_OUTPUT_DIR)); }

/* ───────── 小物 ───────── */
function uid_(prefix, len) { return prefix + Utilities.getUuid().replace(/-/g, '').slice(0, len || 12); }
function nowIso_() { return new Date().toISOString(); }
function fmtDate_(d, pattern) { return Utilities.formatDate(d || new Date(), 'Asia/Tokyo', pattern || 'yyyy-MM-dd HH:mm'); }
function chunk_(arr, n) { const out = []; for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n)); return out; }
function trimSlashes_(s) { return String(s || '').replace(/^\/+|\/+$/g, ''); }
function joinPath_() { return Array.prototype.slice.call(arguments).map(trimSlashes_).filter(Boolean).join('/'); }
function dirname_(p) { const i = p.lastIndexOf('/'); return i < 0 ? '' : p.slice(0, i); }
function basename_(p) { const i = p.lastIndexOf('/'); return i < 0 ? p : p.slice(i + 1); }
function extOf_(p) { const b = basename_(p); const i = b.lastIndexOf('.'); return i <= 0 ? '' : b.slice(i + 1).toLowerCase(); }
function stripExt_(name) { const e = extOf_(name); return e ? name.slice(0, -(e.length + 1)) : name; }
function isTextPath_(p) { return APP.TEXT_EXT.indexOf(extOf_(p)) >= 0 || /(^|\/)(README|Dockerfile|Makefile)$/i.test(p); }
function safeFileName_(s) { return String(s).replace(/[\\/:*?"<>|\s]+/g, '_').replace(/^[_.]+/, '').slice(0, 60) || 'document'; }
function md5Hex_(s, len) {
  const b = Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, String(s), Utilities.Charset.UTF_8);
  return b.map(x => ('0' + ((x + 256) % 256).toString(16)).slice(-2)).join('').slice(0, len || 32);
}

function text_(s) { return ContentService.createTextOutput(s || '').setMimeType(ContentService.MimeType.TEXT); }
function json_(obj) { return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON); }

/* ───────── HTTP ───────── */
/**
 * @param {string} url
 * @param {{method?:string, headers?:Object, json?:any, payload?:any, contentType?:string, allowError?:boolean, retry?:number, followRedirects?:boolean}} opt
 */
function http_(url, opt) {
  opt = opt || {};
  const params = buildFetchParams_(opt);
  const retry = opt.retry === undefined ? 2 : opt.retry;
  let res;
  for (let i = 0; ; i++) {
    res = UrlFetchApp.fetch(url, params);
    const code = res.getResponseCode();
    if ((code === 429 || code >= 500) && i < retry) {
      const h = res.getAllHeaders();
      const ra = Number(h['Retry-After'] || h['retry-after'] || 0);
      Utilities.sleep(Math.min(ra ? ra * 1000 : 1500 * (i + 1), 15000));
      continue;
    }
    break;
  }
  return wrapResponse_(res, url, opt);
}

function buildFetchParams_(opt) {
  const params = {
    method: (opt.method || 'get').toLowerCase(), muteHttpExceptions: true, headers: opt.headers || {},
    followRedirects: opt.followRedirects === undefined ? true : opt.followRedirects,
  };
  if (opt.json !== undefined) {
    params.contentType = 'application/json; charset=utf-8';
    params.payload = JSON.stringify(opt.json);
  } else if (opt.payload !== undefined) {
    params.payload = opt.payload;
    if (opt.contentType) params.contentType = opt.contentType;
  }
  return params;
}

function wrapResponse_(res, url, opt) {
  const code = res.getResponseCode();
  const text = res.getContentText('UTF-8');
  if (code >= 400 && !opt.allowError) {
    throw new Error(`HTTP ${code} ${(opt.method || 'GET').toUpperCase()} ${String(url).split('?')[0]}: ${text.slice(0, 300)}`);
  }
  return { code, text, ok: code < 400, headers: res.getAllHeaders(), json() { return JSON.parse(text); } };
}

/** 並列取得（UrlFetchApp.fetchAll） reqs: [{url, ...opt}] */
function httpAll_(reqs) {
  if (!reqs.length) return [];
  const out = [];
  chunk_(reqs, 20).forEach(batch => {
    const responses = UrlFetchApp.fetchAll(batch.map(r => Object.assign({ url: r.url }, buildFetchParams_(r))));
    responses.forEach((res, i) => out.push(wrapResponse_(res, batch[i].url, Object.assign({}, batch[i], { allowError: true }))));
  });
  return out;
}

/* ───────── 検索・抜粋 ───────── */
function normKeywords_(kws) {
  const seen = {};
  return (kws || []).map(k => String(k).trim().toLowerCase()).filter(k => k.length >= 2 && !seen[k] && (seen[k] = true));
}

function scoreDoc_(path, text, kws) {
  const lp = String(path).toLowerCase();
  const lt = String(text || '').toLowerCase();
  let s = 0;
  kws.forEach(k => {
    if (lp.indexOf(k) >= 0) s += 5;
    let idx = 0, c = 0;
    while ((idx = lt.indexOf(k, idx)) !== -1 && c < 50) { c++; idx += k.length; }
    s += c;
  });
  return s;
}

function snippet_(text, kws, max) {
  text = String(text || '');
  if (text.length <= max) return text;
  const lt = text.toLowerCase();
  const ranges = [];
  kws.forEach(k => {
    let idx = 0, c = 0;
    while ((idx = lt.indexOf(k, idx)) !== -1 && c < 3) { ranges.push([Math.max(0, idx - 600), Math.min(text.length, idx + 900)]); idx += k.length; c++; }
  });
  if (!ranges.length) return text.slice(0, max);
  ranges.sort((a, b) => a[0] - b[0]);
  const merged = [];
  ranges.forEach(r => { const last = merged[merged.length - 1]; if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]); else merged.push(r.slice()); });
  let out = '';
  for (const r of merged) {
    const piece = (r[0] > 0 ? '…' : '') + text.slice(r[0], r[1]) + (r[1] < text.length ? '…' : '');
    if (out.length + piece.length > max) break;
    out += piece + '\n';
  }
  return out || text.slice(0, max);
}

/** docs: [{path, url, text}] → スコア順の抜粋 */
function rankDocs_(docs, kws, limit) {
  return docs
    .filter(d => d && d.text)
    .map(d => Object.assign({}, d, { score: scoreDoc_(d.path, d.text, kws) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit || 12)
    .map(d => Object.assign(d, { text: snippet_(d.text, kws, APP.PER_DOC_CHAR_CAP) }));
}

function isExcludedPath_(path, excludes) {
  return (excludes || []).some(ex => path === ex || path.indexOf(ex + '/') === 0);
}

/** Markdown冒頭の簡易フロントマター（key: value の1行形式のみ）を読む */
function parseFrontMatter_(text) {
  const s = String(text || '').replace(/^\uFEFF/, '');
  const m = s.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  if (!m) return { meta: {}, body: s };
  const meta = {};
  m[1].split(/\r?\n/).forEach(line => {
    const mm = line.match(/^([\w-]+)\s*[:：]\s*(.*)$/);
    if (mm) meta[mm[1].toLowerCase()] = mm[2].trim().replace(/^["']|["']$/g, '');
  });
  return { meta, body: s.slice(m[0].length) };
}

/** ZIPの振り分け先の既定のフォルダ構成（テンプレート置き場の _folders.md で上書きできる） */
const DEFAULT_FOLDER_TREE = `project-root/
├── 01_docs/              # ドキュメント全般
│   ├── requirements/     # 要件定義・仕様
│   ├── design/           # 設計書（基本/詳細・構成図など）
│   ├── meetings/         # 議事録・打合せメモ
│   └── manuals/          # ユーザー向け・運用向けマニュアル
│
├── 02_src/               # ソースコード（アプリ本体）
│   ├── frontend/
│   ├── backend/
│   └── common/           # 共通モジュール・ライブラリ
│
├── 03_tests/             # テスト関連
│   ├── test-cases/       # テスト仕様書・観点表
│   ├── test-data/        # テストデータ
│   └── results/          # テスト結果・エビデンス
│
├── 04_infra/             # インフラ・環境構成
│   ├── config/           # 各環境の設定ファイル
│   ├── scripts/          # 構築・デプロイ用スクリプト
│   └── docker/           # コンテナ定義など
│
├── 05_ops/               # 運用関連
│   ├── runbooks/         # 運用手順書・障害対応手順
│   ├── monitoring/       # 監視設定・ダッシュボード定義
│   ├── backup/           # バックアップ手順・設定
│   └── logs/             # ログ保管（必要に応じて）
│
├── 06_assets/            # 画像・素材・データファイルなど
│
├── 07_tmp/               # 一時ファイル・作業中の置き場（Git管理外推奨）
│
├── README.md             # プロジェクト概要・各フォルダの説明
└── CHANGELOG.md          # 変更履歴`;

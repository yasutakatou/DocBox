/**
 * 01_Main.gs
 * Webアプリの入口。Slackアプリ1つ分のリクエストをすべてここで受ける。
 *  - POST: Events API（メンション / DM / ホームタブ表示）・スラッシュコマンド（/docbot）・ボタン / モーダル操作
 *  - GET : 動作確認用
 */

function doGet() {
  return text_(`${APP.NAME} は動作しています（版：${APP.VERSION}）。SlackアプリのRequest URLにはこのURLを設定してください。`);
}

function doPost(e) {
  try {
    const params = (e && e.parameter) || {};
    // ボタン・モーダル（application/x-www-form-urlencoded の payload）
    if (params.payload) return handleInteraction_(JSON.parse(params.payload));
    // スラッシュコマンド
    if (params.command) return handleCommand_(params);

    const body = e && e.postData && e.postData.contents ? JSON.parse(e.postData.contents) : {};
    if (body.type === 'url_verification') return text_(body.challenge); // Request URL 登録時の確認
    if (body.type === 'event_callback') return handleEvent_(body);
  } catch (err) {
    console.error('doPost error', err && err.stack || err);
  }
  return text_(''); // Slackの再送ループを避けるため常に200
}

/** Slackからの要求か（GASはHTTPヘッダーを読めないため署名検証の代わりに Verification Token で照合） */
function verified_(token, teamId) {
  if (!token || token !== Props.must('SLACK_VERIFICATION_TOKEN')) { console.warn('verification token mismatch'); return false; }
  const team = Props.get('SLACK_TEAM_ID');
  if (team && teamId && team !== teamId) { console.warn('team mismatch', teamId); return false; }
  return true;
}

/* ───────── 初期セットアップ（エディタから一度だけ実行） ───────── */
function setup() {
  ['SLACK_BOT_TOKEN', 'SLACK_VERIFICATION_TOKEN'].forEach(k => Props.must(k));
  const auth = Slack.api('auth.test', {});
  console.log(`Slack: ${auth.team} に ${auth.user} として接続しました（DocBot 版：${APP.VERSION}）`);
  const hello = LLM.call({ system: '一言で答えてください。', messages: [{ role: 'user', content: '接続確認です。「OK」とだけ返してください。' }], maxTokens: 50 });
  console.log(`Gemini（${LLM.model_()}）: ${hello.text.trim()}`);

  // 取りこぼしたジョブを拾い、テンプレート一覧を温めておくウォッチドッグ（5分毎）
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'watchdog').forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('watchdog').timeBased().everyMinutes(5).create();
  getRootFolder_();

  // アクセス制限の表（無ければ作り、管理者に編集権限を付ける）
  try {
    const ss = AclStore.book_();
    const shared = AclStore.shareWithAdmins_(ss);
    console.log('アクセス制限の表:', ss.getUrl(), shared.length ? `（編集権限：${shared.join(', ')}）` : '（ADMIN_USER_IDS が未設定か、メールアドレスを取得できないため共有していません。表の「共有」から管理者を追加してください）');
  } catch (e) { console.warn('アクセス制限の表を用意できませんでした:', e.message); }

  console.log('GitHubの既定トークン:', Props.get('GITHUB_TOKEN') ? 'あり' : 'なし（Slackの登録画面で置き場ごとに入力。Google Driveは不要）');
  console.log('WebアプリURL:', ScriptApp.getService().getUrl());
}

function getRootFolder_() {
  const id = Props.get('ROOT_FOLDER_ID') || Store.get('ROOT_FOLDER_ID');
  if (id) return DriveApp.getFolderById(id);
  const folder = DriveApp.createFolder('DocBot_data');
  Store.set('ROOT_FOLDER_ID', folder.getId());
  return folder;
}

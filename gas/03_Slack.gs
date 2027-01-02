/**
 * 03_Slack.gs
 * Slack Web API の呼び出し
 */

function slackApi_(token, method, params) {
  const payload = {};
  Object.keys(params || {}).forEach(k => {
    const v = params[k];
    if (v === undefined || v === null || v === '') return;
    payload[k] = typeof v === 'object' ? JSON.stringify(v) : String(v);
  });
  const res = http_('https://slack.com/api/' + method, {
    method: 'post', headers: token ? { Authorization: 'Bearer ' + token } : {}, payload, allowError: true,
  });
  const j = JSON.parse(res.text);
  if (!j.ok) {
    const err = new Error(`Slack ${method}: ${j.error}${j.response_metadata && j.response_metadata.messages ? ' ' + j.response_metadata.messages.join(' / ') : ''}`);
    err.slackError = j.error;
    throw err;
  }
  return j;
}

const Slack = {
  api(method, params) { return slackApi_(Props.must('SLACK_BOT_TOKEN'), method, params); },

  post(channel, threadTs, msg) {
    return this.api('chat.postMessage', Object.assign({ channel, thread_ts: threadTs || undefined, unfurl_links: false, unfurl_media: false }, msg));
  },
  update(channel, ts, msg) { return this.api('chat.update', Object.assign({ channel, ts }, msg)); },
  ephemeral(channel, user, msg, threadTs) {
    return this.api('chat.postEphemeral', Object.assign({ channel, user, thread_ts: threadTs || undefined }, msg));
  },
  /** response_url への応答（ボタンを押したメッセージの差し替え・一時メッセージ） */
  respond(responseUrl, body) {
    if (!responseUrl) return;
    try { http_(responseUrl, { method: 'post', json: body, allowError: true, retry: 0 }); } catch (e) { console.warn(e); }
  },
  openView(triggerId, view) { return this.api('views.open', { trigger_id: triggerId, view }); },
  publishHome(userId, view) { return this.api('views.publish', { user_id: userId, view }); },

  /** Slackに上がったファイルを取得（files:read が必要） */
  downloadFile(fileId) {
    const info = this.api('files.info', { file: fileId }).file;
    const url = info.url_private_download || info.url_private;
    if (!url) throw new Error('ファイルを取得できませんでした: ' + (info.name || fileId));
    const res = UrlFetchApp.fetch(url, { headers: { Authorization: 'Bearer ' + Props.must('SLACK_BOT_TOKEN') }, muteHttpExceptions: true });
    if (res.getResponseCode() >= 400) throw new Error(`ファイルを取得できませんでした（HTTP ${res.getResponseCode()}）`);
    return { name: info.name, size: info.size, blob: res.getBlob() };
  },

  /** テキストをファイルとしてアップロード（files.upload v2 方式） */
  uploadText(channel, threadTs, filename, title, content, comment) {
    const blob = Utilities.newBlob('', 'text/markdown', filename).setDataFromString(content, 'UTF-8');
    const u = this.api('files.getUploadURLExternal', { filename, length: blob.getBytes().length });
    http_(u.upload_url, { method: 'post', payload: blob });
    return this.api('files.completeUploadExternal', {
      files: [{ id: u.file_id, title }], channel_id: channel, thread_ts: threadTs || undefined, initial_comment: comment,
    });
  },
};

/** 本人にだけ見える通知。チャンネルで送れなければDMにする */
function notify_(userId, channel, msg) {
  if (channel && !/^D/.test(channel)) {
    try { return Slack.ephemeral(channel, userId, msg); } catch (e) { console.warn('ephemeral failed, fallback to DM', e.message); }
  }
  return Slack.post(userId, null, msg);
}

function publishHome_(userId) {
  if (!userId) return;
  try { Slack.publishHome(userId, SlackUI.home(Registry.list(), isAdmin_(userId))); } catch (e) { console.warn('views.publish', e.message); }
}

/** Markdown → Slack mrkdwn（簡易変換）。コードブロック（```）の中はそのまま残す（コマンドや設定を加工しない） */
function mdToMrkdwn_(md) {
  const esc = t => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return String(md).split(/(```[\s\S]*?```)/).map((part, i) => {
    if (i % 2 === 1) return esc(part);
    return esc(part)
      .replace(/^&gt;\s?/gm, '> ')
      .replace(/^#{1,6}\s+(.+)$/gm, '*$1*')
      .replace(/\*\*(.+?)\*\*/g, '*$1*')
      .replace(/^\s*[-*]\s+/gm, '• ')
      .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<$2|$1>');
  }).join('');
}

function esc_(s) { return String(s === undefined || s === null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }

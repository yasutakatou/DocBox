// Gemini クライアント：リクエストの形・Google検索グラウンディング・出典URLの解決・エラー時の文言
const assert = require('assert');
const { makeEnv } = require('./harness');
const env = makeEnv(process.argv[2]);
const { ctx, run } = env;
let failures = 0;
const step = (name, fn) => { try { fn(); console.log('✓', name); } catch (e) { failures++; console.log('✗', name, '\n   ', e.stack.split('\n').slice(0, 3).join('\n    ')); } };

const sent = [];
let reply = null;
const res = (code, body, headers) => ({ getResponseCode: () => code, getContentText: () => (typeof body === 'string' ? body : JSON.stringify(body)), getAllHeaders: () => headers || {} });
ctx.__fetch = (url, p) => {
  if (/grounding-api-redirect\/(\w+)/.test(url)) {
    assert.strictEqual(p.followRedirects, false);
    return res(302, '', { Location: 'https://real.example.com/' + url.match(/redirect\/(\w+)/)[1] });
  }
  sent.push({ url, headers: p.headers, body: JSON.parse(p.payload) });
  return reply;
};

step('APIキーが無ければ分かりやすいエラー', () => {
  assert.throws(() => run(`LLM.call({system:'s', messages:[{role:'user', content:'x'}]})`), /GEMINI_API_KEY/);
});

env.props.script.GEMINI_API_KEY = 'dummy-gemini-key';

step('通常の呼び出し：systemInstruction・モデル・思考パートは除外', () => {
  reply = res(200, { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '考え中', thought: true }, { text: '## 1. 概要\n' }, { text: '本文' }] } }] });
  const r = JSON.parse(run(`JSON.stringify(LLM.call({system:'あなたは担当です', messages:[{role:'user', content:'依頼'}], maxTokens: 4000}))`));
  const s = sent.pop();
  assert.ok(s.url.startsWith('https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-latest:generateContent'), s.url);
  assert.strictEqual(s.headers['x-goog-api-key'], 'dummy-gemini-key');
  assert.deepStrictEqual(s.body.systemInstruction, { parts: [{ text: 'あなたは担当です' }] });
  assert.deepStrictEqual(s.body.contents, [{ role: 'user', parts: [{ text: '依頼' }] }]);
  assert.strictEqual(s.body.generationConfig.maxOutputTokens, 4000 + 8192);
  assert.ok(!s.body.tools);
  assert.strictEqual(r.text, '## 1. 概要\n本文');
});

step('JSONモード：responseMimeType を付け、コードフェンス付きでも読める', () => {
  reply = res(200, { candidates: [{ content: { parts: [{ text: '```json\n{"indices":[0,2]}\n```' }] } }] });
  const r = JSON.parse(run(`JSON.stringify(LLM.json({system:'s', messages:[{role:'user', content:'x'}]}))`));
  assert.strictEqual(sent.pop().body.generationConfig.responseMimeType, 'application/json');
  assert.deepStrictEqual(r, { indices: [0, 2] });
});

step('Web調査：google_search ツールを付け、出典の転送リンクを元のURLに解決', () => {
  reply = res(200, { candidates: [{ content: { parts: [{ text: '<template>x</template>' }] }, groundingMetadata: { groundingChunks: [
    { web: { uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/AAA', title: 'ipa.go.jp' } },
    { web: { uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/AAA', title: 'ipa.go.jp' } },
    { web: { uri: 'https://direct.example.org/x', title: 'example.org' } },
  ] } }] });
  const r = JSON.parse(run(`JSON.stringify(LLM.call({system:'s', messages:[{role:'user', content:'x'}], webSearch: true, json: true}))`));
  const s = sent.pop();
  assert.deepStrictEqual(s.body.tools, [{ google_search: {} }]);
  assert.ok(!s.body.generationConfig.responseMimeType, '検索ツールとJSONモードは併用しない');
  assert.deepStrictEqual(r.references, [{ url: 'https://real.example.com/AAA', title: 'ipa.go.jp' }, { url: 'https://direct.example.org/x', title: 'example.org' }]);
});

step('エラー：HTTPエラー・ブロック・出力上限', () => {
  reply = res(400, { error: { message: 'API key not valid' } });
  assert.throws(() => run(`LLM.call({messages:[{role:'user', content:'x'}]})`), /HTTP 400\): API key not valid/);
  reply = res(200, { promptFeedback: { blockReason: 'SAFETY' } });
  assert.throws(() => run(`LLM.call({messages:[{role:'user', content:'x'}]})`), /SAFETY/);
  reply = res(200, { candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: '…', thought: true }] } }] });
  assert.throws(() => run(`LLM.call({messages:[{role:'user', content:'x'}]})`), /上限/);
});

step('Vertex AI：APIキーが無く VERTEX_PROJECT_ID があればOAuthで呼ぶ', () => {
  delete env.props.script.GEMINI_API_KEY;
  env.props.script.VERTEX_PROJECT_ID = 'my-proj';
  env.props.script.GEMINI_MODEL = 'gemini-2.5-pro';
  reply = res(200, { candidates: [{ content: { parts: [{ text: 'OK' }] } }] });
  run(`LLM.call({messages:[{role:'user', content:'x'}]})`);
  let s = sent.pop();
  assert.strictEqual(s.url, 'https://aiplatform.googleapis.com/v1/projects/my-proj/locations/global/publishers/google/models/gemini-2.5-pro:generateContent');
  assert.strictEqual(s.headers.Authorization, 'Bearer tok');
  env.props.script.VERTEX_LOCATION = 'asia-northeast1';
  run(`LLM.call({messages:[{role:'user', content:'x'}]})`);
  s = sent.pop();
  assert.ok(s.url.startsWith('https://asia-northeast1-aiplatform.googleapis.com/v1/projects/my-proj/locations/asia-northeast1/'), s.url);
});

console.log(failures ? `\n${failures} 件失敗` : '\nすべて成功');
process.exit(failures ? 1 : 0);

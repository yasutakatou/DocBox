// ファイルの読み込み順：GASはエディタに並んだ順にファイルを読み込む。どの順番でも読み込めて、Slackの確認（challenge）に応答できるか
const assert = require('assert');
const { makeEnv } = require('./harness');
let failures = 0;
const step = (name, fn) => { try { fn(); console.log('✓', name); } catch (e) { failures++; console.log('✗', name, '\n   ', e.stack.split('\n').slice(0, 3).join('\n    ')); } };

// 乱数の種を固定した並べ替え（毎回同じ結果になるように）
const shuffle = seed => files => {
  const a = files.slice();
  let x = seed;
  for (let i = a.length - 1; i > 0; i--) { x = (x * 1103515245 + 12345) % 2147483648; const j = x % (i + 1); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
};
const orders = [['名前順', f => f], ['逆順', f => f.slice().reverse()], ['00_Config を最後', f => f.filter(x => x !== '00_Config.gs').concat(['00_Config.gs'])]]
  .concat([1, 2, 3, 4, 5, 6, 7, 8].map(n => [`ばらばら（${n}）`, shuffle(n)]));

orders.forEach(([label, order]) => {
  step(`読み込み順：${label}`, () => {
    const env = makeEnv(process.argv[2], { order });
    env.props.script.SLACK_VERIFICATION_TOKEN = 'dummy-verification-token';
    const res = env.run(`doPost(${JSON.stringify({ postData: { contents: JSON.stringify({ type: 'url_verification', challenge: 'abc123', token: 'dummy-verification-token' }) }, parameter: {} })})`);
    assert.strictEqual(res.body, 'abc123', 'challenge に応答する');
    assert.ok(/版：\d{4}-\d{2}-\d{2}/.test(env.run('doGet()').body));
    assert.strictEqual(env.run(`sampleTemplates_().length`), 5);
    assert.strictEqual(env.run(`typeof ZipSteps.s_zip_extract`), 'function');
  });
});

console.log(failures ? `\n${failures} 件失敗` : '\nすべて成功');
process.exit(failures ? 1 : 0);

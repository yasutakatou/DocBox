/**
 * 07_LLM.gs
 * Gemini クライアント。Web事例の調査には「Google検索によるグラウンディング」（tools: google_search）を使う。
 *
 * 接続方法は2通り（どちらか一方を設定）
 *  A. Gemini API（Google AI Studio のAPIキー）… GEMINI_API_KEY
 *  B. Vertex AI（APIキー不要。GASのOAuthで呼ぶ）… VERTEX_PROJECT_ID（任意で VERTEX_LOCATION、既定 global）
 *     ※ appsscript.json の oauthScopes に https://www.googleapis.com/auth/cloud-platform を追加し、
 *       GASプロジェクトを Vertex AI API を有効にしたGoogle Cloudプロジェクトに紐づける必要がある
 * モデルは GEMINI_MODEL で変更できる（既定 gemini-flash-latest）。
 */

const LLM = {
  model_() { return Props.get('GEMINI_MODEL', APP.DEFAULT_MODEL); },

  endpoint_() {
    const model = encodeURIComponent(this.model_());
    const key = Props.get('GEMINI_API_KEY');
    if (key) {
      return { url: `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, headers: { 'x-goog-api-key': key } };
    }
    const project = Props.get('VERTEX_PROJECT_ID');
    if (project) {
      const loc = Props.get('VERTEX_LOCATION', 'global');
      const host = loc === 'global' ? 'aiplatform.googleapis.com' : `${loc}-aiplatform.googleapis.com`;
      return {
        url: `https://${host}/v1/projects/${encodeURIComponent(project)}/locations/${loc}/publishers/google/models/${model}:generateContent`,
        headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() },
      };
    }
    throw new Error('Geminiの設定がありません。スクリプトプロパティ GEMINI_API_KEY（または VERTEX_PROJECT_ID）を設定してください。');
  },

  /**
   * @param {{system:string, messages:Array<{role:string, content:string}>, maxTokens?:number, webSearch?:boolean|Object, json?:boolean}} req
   * @return {{text:string, finishReason:string, references:Array<{url:string,title:string}>}}
   */
  call(req) {
    const ep = this.endpoint_();
    const body = {
      contents: req.messages.map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: String(m.content) }] })),
      generationConfig: {
        // 2.5以降のモデルは「思考」のトークンも出力上限に含まれるため、本文の上限より多めに確保する
        maxOutputTokens: (req.maxTokens || 4000) + APP.THINKING_TOKEN_ALLOWANCE,
        temperature: req.json ? 0.2 : 0.4,
      },
    };
    if (req.system) body.systemInstruction = { parts: [{ text: req.system }] };
    if (req.webSearch) body.tools = [{ google_search: {} }];
    else if (req.json) body.generationConfig.responseMimeType = 'application/json'; // 検索ツールとは併用しない

    const res = http_(ep.url, { method: 'post', json: body, headers: ep.headers, retry: 3, allowError: true });
    if (!res.ok) {
      let msg = res.text.slice(0, 300);
      try { msg = res.json().error.message || msg; } catch (e) { /* noop */ }
      throw new Error(`Gemini API (HTTP ${res.code}): ${msg}`);
    }
    const j = res.json();
    if (j.promptFeedback && j.promptFeedback.blockReason) throw new Error('Geminiが依頼を受け付けませんでした（' + j.promptFeedback.blockReason + '）');
    const cand = (j.candidates || [])[0];
    if (!cand) throw new Error('Geminiから応答がありませんでした');
    const text = ((cand.content && cand.content.parts) || []).filter(p => p.text && !p.thought).map(p => p.text).join('');
    if (!text.trim()) {
      throw new Error(cand.finishReason === 'MAX_TOKENS'
        ? 'Geminiの出力が上限に達しました。GEMINI_MODEL を変えるか、依頼を絞ってください'
        : 'Geminiの応答が空でした（' + (cand.finishReason || '不明') + '）');
    }
    return { text, finishReason: cand.finishReason || '', references: this.referencesOf_(cand.groundingMetadata) };
  },

  /** グラウンディングの出典。Gemini API の出典URLは転送用リンクのため、元のURLに解決しておく */
  referencesOf_(gm) {
    const chunks = ((gm && gm.groundingChunks) || []).map(c => c.web).filter(w => w && w.uri);
    const seen = {};
    const refs = chunks.filter(w => !seen[w.uri] && (seen[w.uri] = true)).slice(0, 15).map(w => ({ url: w.uri, title: w.title || w.uri }));
    const redirects = refs.filter(r => /grounding-api-redirect/.test(r.url));
    if (redirects.length) {
      try {
        const res = UrlFetchApp.fetchAll(redirects.map(r => ({ url: r.url, method: 'get', followRedirects: false, muteHttpExceptions: true })));
        res.forEach((x, i) => {
          const h = x.getAllHeaders();
          const loc = h.Location || h.location;
          if (loc && /^https?:\/\//.test(loc)) redirects[i].url = loc;
        });
      } catch (e) { console.warn('resolve grounding urls', e.message); }
    }
    return refs;
  },

  json(req) {
    const r = this.call(Object.assign({}, req, { json: true }));
    return extractJson_(r.text);
  },
};

function extractJson_(text) {
  const fenced = String(text).match(/```(?:json)?\s*([\s\S]*?)```/);
  const raw = fenced ? fenced[1] : String(text);
  const s = raw.indexOf('{'), e = raw.lastIndexOf('}');
  if (s < 0 || e < s) throw new Error('LLMの応答からJSONを取り出せませんでした: ' + String(text).slice(0, 200));
  return JSON.parse(raw.slice(s, e + 1));
}

function extractTag_(text, tag) {
  const m = String(text).match(new RegExp('<' + tag + '>\\s*([\\s\\S]*?)\\s*</' + tag + '>'));
  return m ? m[1].trim() : '';
}

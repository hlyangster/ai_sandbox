// 各家 API 的串流呼叫與模型清單。全部直接從瀏覽器呼叫。

export const PROVIDERS = {
  openai: {
    label: 'ChatGPT (OpenAI)',
    short: 'ChatGPT',
    keyUrl: 'https://platform.openai.com/api-keys',
    keyHint: 'sk-...',
    fallback: ['gpt-4o-mini', 'gpt-4o'],
  },
  gemini: {
    label: 'Gemini (Google)',
    short: 'Gemini',
    keyUrl: 'https://aistudio.google.com/apikey',
    keyHint: 'AIza...',
    fallback: ['gemini-2.5-flash', 'gemini-2.5-pro'],
  },
  anthropic: {
    label: 'Claude (Anthropic)',
    short: 'Claude',
    keyUrl: 'https://console.anthropic.com/settings/keys',
    keyHint: 'sk-ant-...',
    fallback: ['claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-opus-5-5'],
  },
};

// ---------- helpers ----------
async function errorText(res) {
  let t = '';
  try { t = await res.text(); } catch {}
  try {
    const j = JSON.parse(t);
    const e = Array.isArray(j) ? j[0]?.error : j.error;
    t = e?.message || e || t;
  } catch {}
  return `HTTP ${res.status}：${String(t).slice(0, 500) || res.statusText}`;
}

async function* sse(res) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const parse = chunk =>
    chunk.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).replace(/^ /, '')).join('\n');
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let m;
    while ((m = /\r?\n\r?\n/.exec(buf))) {
      const data = parse(buf.slice(0, m.index));
      buf = buf.slice(m.index + m[0].length);
      if (data) yield data;
    }
  }
  const rest = parse(buf);
  if (rest) yield rest;
}

function json(d) { try { return JSON.parse(d); } catch { return null; } }

// ---------- OpenAI ----------
async function openai({ model, key, history, params, signal, onText, onUsage }) {
  const messages = [];
  if (params.system) messages.push({ role: 'system', content: params.system });
  for (const m of history) {
    if (m.role === 'user' && m.images?.length) {
      messages.push({
        role: 'user',
        content: [
          ...(m.text ? [{ type: 'text', text: m.text }] : []),
          ...m.images.map(i => ({ type: 'image_url', image_url: { url: `data:${i.mime};base64,${i.data}` } })),
        ],
      });
    } else messages.push({ role: m.role, content: m.text });
  }
  const body = { model, messages, stream: true, stream_options: { include_usage: true } };
  if (params.maxTokens) body.max_completion_tokens = params.maxTokens;
  if (params.useTemp) body.temperature = params.temperature;

  const call = () => fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST', signal,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
  });
  let res = await call();
  // 部分推理模型不支援 temperature，自動拿掉重送
  if (res.status === 400 && 'temperature' in body && /temperature/i.test(await res.clone().text())) {
    delete body.temperature;
    res = await call();
  }
  if (!res.ok) throw new Error(await errorText(res));
  for await (const d of sse(res)) {
    if (d === '[DONE]') break;
    const j = json(d);
    if (!j) continue;
    if (j.error) throw new Error(j.error.message || JSON.stringify(j.error));
    const c = j.choices?.[0]?.delta?.content;
    if (c) onText(c);
    if (j.usage) onUsage({ in: j.usage.prompt_tokens, out: j.usage.completion_tokens });
  }
}

// ---------- Gemini ----------
async function gemini({ model, key, history, params, signal, onText, onUsage }) {
  const contents = history.map(m => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [
      ...(m.text ? [{ text: m.text }] : []),
      ...(m.images || []).map(i => ({ inline_data: { mime_type: i.mime, data: i.data } })),
    ],
  }));
  const body = { contents, generationConfig: {} };
  if (params.system) body.systemInstruction = { parts: [{ text: params.system }] };
  if (params.maxTokens) body.generationConfig.maxOutputTokens = params.maxTokens;
  if (params.useTemp) body.generationConfig.temperature = params.temperature;

  const id = model.replace(/^models\//, '');
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(id)}:streamGenerateContent?alt=sse`,
    { method: 'POST', signal, headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key }, body: JSON.stringify(body) },
  );
  if (!res.ok) throw new Error(await errorText(res));
  for await (const d of sse(res)) {
    const j = json(d);
    if (!j) continue;
    if (j.error) throw new Error(j.error.message || JSON.stringify(j.error));
    for (const part of j.candidates?.[0]?.content?.parts || []) {
      if (part.text && !part.thought) onText(part.text);
    }
    const u = j.usageMetadata;
    if (u) onUsage({ in: u.promptTokenCount, out: (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0) });
    const fr = j.candidates?.[0]?.finishReason;
    if (fr && !['STOP', 'MAX_TOKENS', 'FINISH_REASON_UNSPECIFIED'].includes(fr)) onText(`\n\n_（結束原因：${fr}）_`);
    if (j.promptFeedback?.blockReason) throw new Error(`提示被封鎖：${j.promptFeedback.blockReason}`);
  }
}

// ---------- Anthropic ----------
const ANTHROPIC_HEADERS = key => ({
  'Content-Type': 'application/json',
  'x-api-key': key,
  'anthropic-version': '2023-06-01',
  'anthropic-dangerous-direct-browser-access': 'true',
});

async function anthropic({ model, key, history, params, signal, onText, onUsage }) {
  const messages = history.map(m => {
    if (m.role === 'user' && m.images?.length) {
      return {
        role: 'user',
        content: [
          ...m.images.map(i => ({ type: 'image', source: { type: 'base64', media_type: i.mime, data: i.data } })),
          ...(m.text ? [{ type: 'text', text: m.text }] : []),
        ],
      };
    }
    return { role: m.role, content: m.text };
  });
  const body = { model, messages, max_tokens: params.maxTokens || 4096, stream: true };
  if (params.system) body.system = params.system;
  if (params.useTemp) body.temperature = Math.min(1, params.temperature);

  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST', signal, headers: ANTHROPIC_HEADERS(key), body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(await errorText(res));
  const usage = {};
  for await (const d of sse(res)) {
    const j = json(d);
    if (!j) continue;
    if (j.type === 'error') throw new Error(j.error?.message || 'Anthropic 串流錯誤');
    if (j.type === 'message_start') usage.in = j.message?.usage?.input_tokens;
    if (j.type === 'content_block_delta' && j.delta?.type === 'text_delta') onText(j.delta.text);
    if (j.type === 'message_delta' && j.usage) { usage.out = j.usage.output_tokens; onUsage({ ...usage }); }
  }
}

const IMPL = { openai, gemini, anthropic };

export function streamChat(provider, opts) {
  return IMPL[provider](opts);
}

// ---------- 模型清單 ----------
export async function fetchModels(provider, key) {
  if (provider === 'openai') {
    const res = await fetch('https://api.openai.com/v1/models', { headers: { Authorization: `Bearer ${key}` } });
    if (!res.ok) throw new Error(await errorText(res));
    const j = await res.json();
    return j.data
      .map(m => m.id)
      .filter(id => /^(gpt|o\d|chatgpt)/.test(id) && !/(embed|tts|whisper|dall-e|audio|realtime|transcribe|image|moderation|search|instruct)/.test(id))
      .sort((a, b) => b.localeCompare(a));
  }
  if (provider === 'gemini') {
    const res = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000', {
      headers: { 'x-goog-api-key': key },
    });
    if (!res.ok) throw new Error(await errorText(res));
    const j = await res.json();
    return (j.models || [])
      .filter(m => m.supportedGenerationMethods?.includes('generateContent'))
      .map(m => m.name.replace(/^models\//, ''))
      .filter(id => /^gemini|^gemma/.test(id) && !/(embedding|aqa|tts|image-generation)/.test(id))
      .sort((a, b) => b.localeCompare(a));
  }
  if (provider === 'anthropic') {
    const res = await fetch('https://api.anthropic.com/v1/models?limit=1000', { headers: ANTHROPIC_HEADERS(key) });
    if (!res.ok) throw new Error(await errorText(res));
    const j = await res.json();
    return j.data.map(m => m.id);
  }
  return [];
}

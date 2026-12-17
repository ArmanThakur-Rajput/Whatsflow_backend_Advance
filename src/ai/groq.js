/**
 * groq.js — thin client for Groq's OpenAI-compatible chat API (the AI "brain").
 *
 * ENV:  GROQ_API_KEY   (required)
 *       GROQ_MODEL     (optional, default llama-3.3-70b-versatile — check your Groq console for current names)
 */
const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const DEFAULT_MODEL = 'llama-3.3-70b-versatile';

const isConfigured = () => !!process.env.GROQ_API_KEY;

async function chat(messages, { json = false, temperature = 0.4, maxTokens = 500, timeoutMs = 20000 } = {}) {
  if (!isConfigured()) throw new Error('GROQ_API_KEY not set');

  const body = {
    model: process.env.GROQ_MODEL || DEFAULT_MODEL,
    messages,
    temperature,
    max_tokens: maxTokens,
    ...(json ? { response_format: { type: 'json_object' } } : {}),
  };

  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(GROQ_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.GROQ_API_KEY}` },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      if (res.status === 429 || res.status >= 500) {
        lastErr = new Error(`Groq HTTP ${res.status}`);
        await new Promise((r) => setTimeout(r, 800));
        continue;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error?.message || `Groq HTTP ${res.status}`);
      return String(data?.choices?.[0]?.message?.content || '').trim();
    } catch (e) {
      lastErr = e;
      if (e.name !== 'AbortError') break;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr || new Error('Groq request failed');
}

/** chat() that must return a JSON object. Returns null if the model returns garbage. */
async function chatJSON(messages, opts = {}) {
  const raw = await chat(messages, { ...opts, json: true });
  try {
    return JSON.parse(raw);
  } catch {
    const m = raw.match(/\{[\s\S]*\}/);   // tolerate stray text around the JSON
    if (m) { try { return JSON.parse(m[0]); } catch { /* fallthrough */ } }
    return null;
  }
}

module.exports = { isConfigured, chat, chatJSON };

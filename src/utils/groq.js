// Minimal Groq (OpenAI-compatible) client. Every failure carries `retryable` and, for rate limits,
// `retryAfterMs`, so the queue worker knows whether to try again and how long to wait.
const URL = 'https://api.groq.com/openai/v1/chat/completions';

class GroqError extends Error {
  constructor(message, { status = 0, retryable = true, retryAfterMs = 0 } = {}) {
    super(message);
    Object.assign(this, { status, retryable, retryAfterMs });
  }
}

// "Please try again in 7.66s" / "2m5.2s" / "340ms"
function waitFromText(text = '') {
  const m = /try again in\s+(?:(\d+)h)?(?:(\d+)m(?!s))?(?:([\d.]+)s)?(?:([\d.]+)ms)?/i.exec(text);
  if (!m) return 0;
  const [, h, min, sec, ms] = m;
  return Math.ceil((Number(h || 0) * 3600 + Number(min || 0) * 60 + Number(sec || 0)) * 1000 + Number(ms || 0));
}

// Groq retires models every few months (the Llama 3.x ones were shut down in Aug 2026). GROQ_MODEL goes first;
// if Groq says a model no longer exists, the next one is tried, and the one that worked is remembered.
const FALLBACKS = ['openai/gpt-oss-120b', 'openai/gpt-oss-20b'];
let working = null;

// models sometimes wrap the JSON in ```fences``` or add a sentence around it: take the outermost {...}
function extractJson(text) {
  if (typeof text !== 'string') return null;
  const t = text.replace(/```(?:json)?/gi, '').trim();
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(t.slice(a, b + 1)); } catch { return null; }
}

const modelList = () => [...new Set([working, process.env.GROQ_MODEL, ...FALLBACKS].filter(Boolean))];
const modelGone = (status, body) => {
  const code = body?.error?.code || '';
  return code === 'model_not_found' || code === 'model_decommissioned' || /does not exist|decommissioned|no longer supported/i.test(body?.error?.message || '')
    ? true : status === 404 && /model/i.test(body?.error?.message || '');
};

async function callOnce(model, messages, maxTokens, key) {
  const reasoning = /gpt-oss/i.test(model);
  let res, body;
  try {
    res = await fetch(URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model, messages, temperature: 0, ...(reasoning ? {} : { response_format: { type: 'json_object' } }),
        // gpt-oss "thinks" first and the thinking counts toward the limit: keep it short and leave room for the JSON
        ...(reasoning ? { reasoning_effort: 'low', max_completion_tokens: Math.max(maxTokens, 1500) } : { max_tokens: maxTokens }),
      }),
      signal: AbortSignal.timeout(30000),
    });
    body = await res.json().catch(() => ({}));
  } catch (err) {                                   // network / timeout
    throw new GroqError(`Groq unreachable: ${err.message}`);
  }
  if (!res.ok) {
    const msg = body?.error?.message || `Groq HTTP ${res.status}`;
    const header = Number(res.headers.get('retry-after')) * 1000 || 0;
    const retryAfterMs = Math.max(header, waitFromText(msg));
    const transient = res.status === 429 || res.status === 408 || res.status >= 500 || body?.error?.code === 'json_validate_failed';
    const rescued = body?.error?.code === 'json_validate_failed' ? extractJson(body.error.failed_generation) : null;
    if (rescued) return rescued;
    const err = new GroqError(msg, { status: res.status, retryable: transient, retryAfterMs });
    err.modelGone = modelGone(res.status, body);
    throw err;
  }
  const parsed = extractJson(body?.choices?.[0]?.message?.content);
  if (!parsed) throw new GroqError(`Groq returned no valid JSON (finish: ${body?.choices?.[0]?.finish_reason || '?'})`);   // retryable
  return parsed;
}

async function chatJson(messages, { maxTokens = 300 } = {}) {
  const key = process.env.GROQ_API_KEY;
  if (!key) throw new GroqError('GROQ_API_KEY is not set', { retryable: false });
  let last;
  for (const model of modelList()) {
    try {
      const out = await callOnce(model, messages, maxTokens, key);
      working = model;
      return out;
    } catch (err) {
      last = err;
      if (!err.modelGone) throw err;                 // only "this model is gone" moves on to the next model
      if (working === model) working = null;
      console.warn(`[GROQ] model ${model} is not available, trying the next one`);
    }
  }
  last.retryable = false;                            // every model we know is gone: retrying will not help
  throw last;
}

module.exports = { chatJson, GroqError };

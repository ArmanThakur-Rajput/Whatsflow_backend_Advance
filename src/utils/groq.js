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

async function chatJson(messages, { maxTokens = 300 } = {}) {
  const key = process.env.GROQ_API_KEY;
  if (!key) throw new GroqError('GROQ_API_KEY is not set', { retryable: false });

  let res, body;
  try {
    res = await fetch(URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: process.env.GROQ_MODEL || 'llama-3.3-70b-versatile',
        messages, temperature: 0, max_tokens: maxTokens,
        response_format: { type: 'json_object' },
      }),
      signal: AbortSignal.timeout(25000),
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
    throw new GroqError(msg, { status: res.status, retryable: transient, retryAfterMs });
  }

  try {
    return JSON.parse(body.choices[0].message.content);
  } catch {
    throw new GroqError('Groq returned invalid JSON');   // retryable: next call usually fixes it
  }
}

module.exports = { chatJson, GroqError };

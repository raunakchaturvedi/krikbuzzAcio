// One adapter for any OpenAI-compatible chat endpoint (Groq, Gemini, OpenRouter, custom).
// Returns null on every failure so callers always have a non-LLM path.
const PROVIDERS = {
  groq: { base: 'https://api.groq.com/openai/v1', model: 'openai/gpt-oss-20b', key: 'GROQ_API_KEY' },
  gemini: { base: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-3.5-flash-lite', key: 'GEMINI_API_KEY' },
  openrouter: { base: 'https://openrouter.ai/api/v1', model: 'openai/gpt-oss-20b', key: 'OPENROUTER_API_KEY' },
};

export function createLlm(env = process.env) {
  const name = env.LLM_PROVIDER || Object.keys(PROVIDERS).find((p) => env[PROVIDERS[p].key]);
  const preset = PROVIDERS[name] ?? {};
  const base = env.LLM_BASE_URL || preset.base;
  const key = env.LLM_API_KEY || env[preset.key];
  const model = env.LLM_MODEL || preset.model;
  if (!base || !key || !model) return { enabled: false, complete: async () => null };

  // Back off after rate limits or errors, separately per task: a throttled
  // commentary stream must not switch off moderation or Ask.
  const breakers = new Map();
  const breaker = (task) => breakers.get(task) ?? breakers.set(task, { pausedUntil: 0, failures: 0 }).get(task);

  async function complete(system, user, { task = 'other', timeoutMs = 3000, maxTokens = 400 } = {}) {
    const b = breaker(task);
    if (Date.now() < b.pausedUntil) return null;
    try {
      const res = await fetch(`${base.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        signal: AbortSignal.timeout(timeoutMs),
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify({
          model,
          temperature: 0.4,
          max_tokens: maxTokens,
          ...(model.includes('gpt-oss') ? { reasoning_effort: 'low' } : {}),
          messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
        }),
      });
      if (!res.ok) throw Object.assign(new Error(`LLM HTTP ${res.status}`), { status: res.status });
      const text = (await res.json()).choices?.[0]?.message?.content?.trim();
      b.failures = 0;
      return text || null;
    } catch (err) {
      b.failures += 1;
      if (err.status === 429 || b.failures >= 3) b.pausedUntil = Date.now() + 30_000;
      console.warn(`llm ${task}:`, err.message);
      return null;
    }
  }

  return { enabled: true, complete, model };
}

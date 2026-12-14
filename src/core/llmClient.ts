import { config, resolveActiveLlmProvider } from '../config.js';
import { politeFetch } from './rateLimiter.js';

export interface LlmJsonRequest {
  systemPrompt: string;
  userPrompt: string;
  subjectId?: string | null;
  subjectName?: string | null;
}

export interface LlmJsonResponse {
  provider: 'ollama' | 'openai' | 'gemini';
  model: string;
  rawText: string;
}

export async function generateStructuredJson(
  req: LlmJsonRequest,
): Promise<LlmJsonResponse | null> {
  const active = resolveActiveLlmProvider();
  if (active === 'none') return null;

  const trace = {
    subjectId: req.subjectId ?? null,
    subjectName: req.subjectName ?? null,
  };

  if (active === 'ollama') {
    const model = config.llm.ollamaModel;
    const base = config.llm.ollamaBaseUrl.replace(/\/$/, '');
    const res = await politeFetch(`${base}/api/chat`, {
      provider: 'ollama',
      ...trace,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        stream: false,
        format: 'json',
        options: { temperature: 0.35 },
        messages: [
          { role: 'system', content: req.systemPrompt },
          { role: 'user', content: req.userPrompt },
        ],
      }),
      timeoutMs: 30_000,
      maxAttempts: 1,
    });
    if (!res.ok) return null;
    const json = JSON.parse(res.bodyText) as { message?: { content?: string } };
    const text = json.message?.content?.trim();
    return text ? { provider: 'ollama', model, rawText: text } : null;
  }

  if (active === 'openai') {
    const model = config.llm.openaiModel;
    const base = config.llm.openaiBaseUrl.replace(/\/$/, '');
    const res = await politeFetch(`${base}/chat/completions`, {
      provider: 'openai',
      ...trace,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.llm.openaiApiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0.4,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: req.systemPrompt },
          { role: 'user', content: req.userPrompt },
        ],
      }),
      timeoutMs: 20_000,
      maxAttempts: 1,
    });
    if (!res.ok) return null;
    const json = JSON.parse(res.bodyText) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const text = json.choices?.[0]?.message?.content?.trim();
    return text ? { provider: 'openai', model, rawText: text } : null;
  }

  // Gemini
  const model = config.llm.geminiModel;
  const res = await politeFetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      model,
    )}:generateContent?key=${encodeURIComponent(config.llm.geminiApiKey)}`,
    {
      provider: 'gemini',
      ...trace,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: req.systemPrompt }] },
        contents: [{ parts: [{ text: req.userPrompt }] }],
        generationConfig: {
          temperature: 0.4,
          responseMimeType: 'application/json',
        },
      }),
      timeoutMs: 18_000,
      maxAttempts: 1,
    },
  );
  if (!res.ok) return null;
  const json = JSON.parse(res.bodyText) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  const text = json.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
  return text ? { provider: 'gemini', model, rawText: text } : null;
}

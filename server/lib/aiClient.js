// server/lib/aiClient.js
//
// Server-side LLM client. Reads provider/model/key/baseUrl from config and
// dispatches to the right shape. The browser never sees the API key.
//
// Two providers supported:
//   - OpenAI: GPT-5* models use /v1/responses with json_object format and
//     reasoning.effort=minimal; older models use /v1/chat/completions.
//   - Anthropic: /v1/messages with x-api-key + anthropic-version headers.

import { config } from '../config.js';

async function fetchWithTimeout(url, init = {}, timeoutMs = config.ai.timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function callOpenAI(model, systemPrompt, userPrompt, maxTokens) {
  const isGpt5 = model.startsWith('gpt-5');
  let endpoint, body;

  if (isGpt5) {
    endpoint = `${config.ai.baseUrl}/v1/responses`;
    body = {
      model,
      input: [
        { role: 'developer', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      max_output_tokens: maxTokens,
      text: { format: { type: 'json_object' } },
      reasoning: { effort: 'minimal' },
    };
  } else {
    endpoint = `${config.ai.baseUrl}/v1/chat/completions`;
    body = {
      model,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      temperature: 0.3,
      max_tokens: maxTokens,
      response_format: { type: 'json_object' },
    };
  }

  const res = await fetchWithTimeout(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.ai.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`OpenAI ${res.status}: ${text.slice(0, 500)}`);
  }
  const data = await res.json();

  if (isGpt5) {
    if (data.output_text) return data.output_text.trim();
    const text = data.output
      ?.find((i) => i.type === 'message')
      ?.content?.find((c) => c.type === 'output_text' || c.type === 'text')?.text;
    if (text) return text.trim();
    throw new Error('OpenAI Responses API returned no text');
  }
  const content = data.choices?.[0]?.message?.content;
  if (content) return content.trim();
  throw new Error('OpenAI Chat returned no content');
}

async function callAnthropic(model, systemPrompt, userPrompt, maxTokens) {
  const endpoint = `${config.ai.baseUrl}/v1/messages`;
  const res = await fetchWithTimeout(endpoint, {
    method: 'POST',
    headers: {
      'x-api-key': config.ai.apiKey,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model,
      max_tokens: maxTokens,
      system: systemPrompt,
      messages: [{ role: 'user', content: userPrompt }],
    }),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Anthropic ${res.status}: ${text.slice(0, 500)}`);
  }
  const data = await res.json();
  const text = data.content?.find((c) => c.type === 'text')?.text;
  if (text) return text.trim();
  throw new Error('Anthropic returned no text');
}

/**
 * Dispatch to the configured provider. Caller owns prompt construction; this
 * module just handles HTTP and response shape.
 */
export async function callAI(systemPrompt, userPrompt, maxTokens) {
  if (config.ai.provider === 'anthropic') {
    return callAnthropic(config.ai.model, systemPrompt, userPrompt, maxTokens);
  }
  return callOpenAI(config.ai.model, systemPrompt, userPrompt, maxTokens);
}

/**
 * Parse a JSON-mode AI response. Strips fences if the model added them
 * despite being told not to.
 */
export function parseAIJson(text) {
  const cleaned = text
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  try {
    return JSON.parse(cleaned);
  } catch (e) {
    throw new Error(
      `Failed to parse AI response as JSON: ${e.message}. ` +
        `Response head: ${cleaned.substring(0, 200)}`
    );
  }
}

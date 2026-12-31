import test from 'node:test';
import assert from 'node:assert/strict';
import { candidateGeminiModels, probeGemini, streamGemini, getGeminiDiagnostics, upstreamMessage } from '../src/providers.js';

const cfg = {
  apiKey: 'AIzaTESTFAKEKEY0000000000000',
  baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
  model: 'gemini-3.8-flash',
  visionModel: '',
  thinking: 'low',
  maxTokens: 512,
  timeoutMs: 8000,
  provider: 'gemini',
};

const messages = [
  { role: 'system', content: 'You are Sana.' },
  { role: 'user', content: 'Say OK.' },
];

function mockFetch(handler) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  return () => { globalThis.fetch = original; };
}

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Map([['content-type', 'application/json']]),
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

test('candidateGeminiModels uses models.list from the configured key and ranks text-capable Gemini models', async () => {
  const restore = mockFetch(async (url) => {
    assert.equal(url, 'https://generativelanguage.googleapis.com/v1beta/models');
    return jsonResponse({
      models: [
        { name: 'models/gemini-3.5-flash-lite', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/gemini-2.0-flash', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/gemini-embedding-2', supportedGenerationMethods: ['embedContent'] },
        { name: 'models/imagen-4', supportedGenerationMethods: ['predict'] },
      ],
    });
  });
  try {
    const list = await candidateGeminiModels(cfg, 8);
    assert.equal(list[0], 'gemini-3.8-flash');
    assert.ok(list.includes('gemini-3.5-flash-lite'));
    assert.ok(list.includes('gemini-2.0-flash'));
    assert.ok(!list.some((m) => /embed|imagen/i.test(m)));
  } finally {
    restore();
  }
});

test('streamGemini falls back to an actually available model after HTTP 404 and records activeModel', async () => {
  const requested = [];
  const restore = mockFetch(async (url, options) => {
    if (String(url).endsWith('/models')) {
      return jsonResponse({ models: [{ name: 'models/gemini-3.5-flash-lite', supportedGenerationMethods: ['generateContent'] }] });
    }
    const model = String(url).match(/\/models\/([^:]+):/)?.[1] || '';
    requested.push({ model, url: String(url), body: JSON.parse(options.body) });
    if (model === 'gemini-3.8-flash') {
      return jsonResponse({ error: { code: 404, message: 'models/gemini-3.8-flash is not found for API version v1beta' } }, 404);
    }
    return jsonResponse({ candidates: [{ content: { parts: [{ text: 'OK' }] }, finishReason: 'STOP' }] });
  });
  try {
    let text = '';
    await streamGemini({ cfg, model: cfg.model, messages, images: [], onToken: (t) => { text += t; } });
    assert.equal(text, 'OK');
    assert.ok(requested.some((r) => r.model === 'gemini-3.8-flash'));
    assert.ok(requested.some((r) => r.model === 'gemini-3.7-flash' || r.model === 'gemini-3.5-flash-lite'));
    assert.ok(getGeminiDiagnostics().activeModel, 'active model should be recorded');
  } finally {
    restore();
  }
});

test('probeGemini reports sanitized failure without leaking the API key', async () => {
  const restore = mockFetch(async (url) => {
    if (String(url).endsWith('/models')) return jsonResponse({ models: [] });
    return jsonResponse({ error: { code: 404, message: 'models/gemini-3.8-flash is not found for API version v1beta' } }, 404);
  });
  try {
    const result = await probeGemini(cfg, { force: true });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'MODEL');
    assert.equal(result.status, 404);
    assert.ok(!JSON.stringify(result).includes(cfg.apiKey));
    assert.match(upstreamMessage(404, ''), /model/i);
  } finally {
    restore();
  }
});

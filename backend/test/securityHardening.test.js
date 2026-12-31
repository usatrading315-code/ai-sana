import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/index.js';

const UUID_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const UUID_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const CONV_A = '11111111-1111-4111-8111-111111111111';
const KEY = 'AIzaFAKEKEYFORTESTS000000000000000';

const savedEnv = { ...process.env };
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sana-hardening-'));
process.env.SANA_DATA_DIR = dataDir;
process.env.GEMINI_API_KEY = KEY;
process.env.AI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta'; // never called: mock provider
process.env.AI_MODEL = 'gemini-3.8-flash';
process.env.AI_PROVIDER = 'gemini';
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const target = String(input && input.url ? input.url : input);
  if (target.includes('generativelanguage.googleapis.com')) {
    return {
      ok: true, status: 200,
      headers: new Map([['content-type', 'application/json']]),
      json: async () => ({ models: [] }),
      text: async () => '{}',
    };
  }
  return realFetch(input, init);
};
process.env.TRUST_PROXY = '0';
delete process.env.SANA_REQUIRE_AUTH;

const app = createApp();
const server = http.createServer(app);

test.before(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
});
test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(dataDir, { recursive: true, force: true });
  process.env = savedEnv;
  globalThis.fetch = realFetch;
});

const origin = () => `http://127.0.0.1:${server.address().port}`;

async function api(urlPath, options = {}) {
  const res = await fetch(`${origin()}${urlPath}`, options);
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, headers: res.headers, body };
}

function post(urlPath, body, headers = {}) {
  return api(urlPath, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...headers }, body: JSON.stringify(body) });
}

test('CORS allows known origins and rejects arbitrary origins', async () => {
  const ok = await api('/api/v1/health', { headers: { Origin: 'https://sana-ai-0ejd.onrender.com' } });
  assert.equal(ok.headers.get('access-control-allow-origin'), 'https://sana-ai-0ejd.onrender.com');
  const bad = await api('/api/v1/health', { headers: { Origin: 'https://evil.example' } });
  assert.equal(bad.headers.get('access-control-allow-origin'), null);
});

test('Signed device session token is issued, verified, and binds device ownership', async () => {
  const session = await post('/api/v1/session', { deviceId: UUID_A });
  assert.equal(session.status, 200);
  assert.ok(session.body.token);
  const auth = { Authorization: `Bearer ${session.body.token}` };

  const tampered = await api(`/api/v1/memory?deviceId=${UUID_A}`, { headers: { Authorization: `Bearer ${session.body.token}x` } });
  assert.equal(tampered.status, 401);

  const own = await post('/api/v1/memory', { deviceId: UUID_A, content: 'Exam on Friday' }, auth);
  assert.equal(own.status, 201);

  const cross = await api(`/api/v1/memory?deviceId=${UUID_B}`, { headers: auth });
  assert.equal(cross.status, 403);

  const strict = await api(`/api/v1/memory?deviceId=${UUID_A}`, { headers: { ...auth, 'X-Force-Auth': '1' } });
  assert.equal(strict.status, 200);

  process.env.SANA_REQUIRE_AUTH = '1';
  const missing = await api(`/api/v1/memory?deviceId=${UUID_A}`);
  assert.equal(missing.status, 401);
  const valid = await api(`/api/v1/memory?deviceId=${UUID_A}`, { headers: auth });
  assert.equal(valid.status, 200);
  delete process.env.SANA_REQUIRE_AUTH;
});

test('Rate limiting enforces 30 chat requests per minute per device regardless of client IP', async () => {
  const deviceId = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc9';
  const conversationId = '22222222-2222-4222-8222-222222222299';
  let code = 200;
  for (let i = 0; i < 31; i += 1) {
    const res = await post('/api/v1/chat', {
      message: 'hi', deviceId, conversationId, language: 'en',
    }, i % 2 ? { 'X-Forwarded-For': `203.0.113.${i}` } : {});
    code = res.status;
    if (code === 429) break;
  }
  assert.equal(code, 429);
});

test('Deterministic identity works in an ongoing conversation', async () => {
  const deviceId = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1';
  const conversationId = '33333333-3333-4333-8333-333333333331';
  const first = await post('/api/v1/chat', { message: 'who are you', deviceId, conversationId, language: 'en' });
  assert.equal(first.status, 200);
  const second = await post('/api/v1/chat', { message: 'who are you', deviceId, conversationId, language: 'en' });
  assert.equal(second.status, 200);
  assert.equal(second.body.knowledge, 'local');
  assert.match(second.body.text, /Rao Abhishek Rao/);
});

test('Health exposes diagnostics and ai/check never leaks the API key', async () => {
  const health = await api('/api/v1/health');
  assert.equal(health.status, 200);
  assert.ok(health.body.ai && typeof health.body.ai === 'object');
  const check = await api('/api/v1/ai/check');
  assert.equal(check.status, 200);
  assert.ok(!JSON.stringify(check.body).includes(KEY));
});

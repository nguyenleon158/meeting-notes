'use strict';

// Ask AI (meeting chat): prompt, output contract, adapters and service (no network).

const { test } = require('node:test');
const assert = require('node:assert');

const { buildChatPrompt, CHAT_HISTORY_LIMIT, CHAT_PROMPT_VERSION } = require('../server/llm/prompts');
const { normalizeChat, LLM_ERROR } = require('../server/llm/contracts');
const { createAnthropicAdapter } = require('../server/llm/providers/anthropic');
const { createCodexAdapter } = require('../server/llm/providers/codex');
const { createLlmService } = require('../server/llm/index');

const meeting = {
  id: 'm1',
  title: 'Budget review',
  date: '2026-12-04',
  duration: 120,
  participants: ['Lan', 'Minh'],
  transcript: [
    { time: 5, speaker: 'Lan', text: 'We approve 50 million for the Q1 campaign.' },
    { time: 65, speaker: 'Minh', text: 'I will send the vendor list by Friday.' }
  ]
};

async function withFetch(handler, run) {
  const originalFetch = global.fetch;
  global.fetch = handler;
  try { return await run(); } finally { global.fetch = originalFetch; }
}

// Keep a developer's real keys out of these tests.
async function withoutKeyEnv(run) {
  const saved = { a: process.env.ANTHROPIC_API_KEY, d: process.env.DEEPSEEK_API_KEY };
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.DEEPSEEK_API_KEY;
  try { return await run(); } finally {
    if (saved.a !== undefined) process.env.ANTHROPIC_API_KEY = saved.a;
    if (saved.d !== undefined) process.env.DEEPSEEK_API_KEY = saved.d;
  }
}

// A streamed Messages API reply (SSE), split across chunks the way a socket
// delivers it. Thinking is on by default for the Claude 5 family; only text
// deltas carry the answer.
function anthropicReply(text, { stopReason = 'end_turn' } = {}) {
  const events = [
    { type: 'message_start', message: { usage: { input_tokens: 321, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hmm' } },
    { type: 'ping' },
    { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: text.slice(0, 5) } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: text.slice(5) } },
    { type: 'message_delta', delta: { stop_reason: stopReason }, usage: { output_tokens: 12 } },
    { type: 'message_stop' }
  ];
  const wire = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
  const bytes = Buffer.from(wire);
  return {
    ok: true,
    status: 200,
    body: (async function* () {
      for (let i = 0; i < bytes.length; i += 37) yield bytes.subarray(i, i + 37);
    })()
  };
}

function service(overrides = {}) {
  return createLlmService({
    runProcess: async () => ({ code: 0, stdout: '', stderr: '' }),
    resolveCodexBinary: () => 'codex',
    summarySchemaFile: '/schemas/summary.json',
    titleSchemaFile: '/schemas/title.json',
    chatSchemaFile: '/schemas/chat.json',
    apiTimeoutMs: 5000,
    codexTimeoutMs: 5000,
    secretStore: { read: async () => 'test-key', write: async () => {}, remove: async () => {} },
    getSettings: async () => ({}),
    ...overrides
  });
}

test('the chat prompt quotes the transcript as untrusted data and asks the question last', () => {
  const prompt = buildChatPrompt(meeting, [], 'Who sends the vendor list?');
  const dataStart = prompt.indexOf('<meeting_data>');
  const dataEnd = prompt.indexOf('</meeting_data>');
  assert.ok(dataStart > 0 && dataEnd > dataStart);
  assert.ok(prompt.slice(dataStart, dataEnd).includes('[1:05] Minh: I will send the vendor list by Friday.'));
  assert.ok(prompt.includes('<previous_conversation>\n(none)\n</previous_conversation>'));
  assert.ok(prompt.trimEnd().endsWith('User question:\nWho sends the vendor list?'));
});

test('the chat prompt keeps only the most recent turns of a long conversation', () => {
  const history = Array.from({ length: CHAT_HISTORY_LIMIT + 6 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user',
    content: `turn-${i}`
  }));
  const prompt = buildChatPrompt(meeting, history, 'And then?');
  assert.ok(!prompt.includes('turn-5\n'), 'oldest turns are dropped');
  assert.ok(!prompt.includes('User: turn-0'));
  assert.ok(prompt.includes(`turn-${CHAT_HISTORY_LIMIT + 5}`), 'newest turn is kept');
  assert.ok(prompt.includes('User: turn-6'), 'first kept turn is the limit-th from the end');
});

test('normalizeChat reads fenced JSON and rejects an empty answer', () => {
  assert.deepStrictEqual(normalizeChat('```json\n{"answer":"Minh, by Friday."}\n```', 'x'), { answer: 'Minh, by Friday.' });
  assert.deepStrictEqual(normalizeChat({ answer: '  trimmed  ' }, 'x'), { answer: 'trimmed' });
  assert.throws(() => normalizeChat('{"answer":"   "}', 'x'), error => error.llmCode === LLM_ERROR.INVALID_OUTPUT);
  assert.throws(() => normalizeChat('not json at all', 'x'), error => error.llmCode === LLM_ERROR.INVALID_OUTPUT);
});

test('a long detailed answer is kept whole', () => {
  const answer = 'Chi tiết. '.repeat(6000).trim();
  assert.strictEqual(normalizeChat({ answer }, 'x').answer.length, answer.length);
});

test('the Anthropic adapter answers from the text block with the Messages API headers', async () => {
  const calls = [];
  const adapter = createAnthropicAdapter({ getKey: async () => 'k-test', timeoutMs: 5000 });
  const result = await withFetch(async (url, init) => {
    calls.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
    return anthropicReply('{"answer":"Lan approved 50 million."}');
  }, () => adapter.chat({ prompt: 'PROMPT', model: 'claude-haiku-5-5' }));

  assert.deepStrictEqual(result.data, { answer: 'Lan approved 50 million.' });
  assert.deepStrictEqual(result.usage, { inputTokens: 321, outputTokens: 12 });
  assert.strictEqual(result.model, 'claude-haiku-5-5');
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].url, 'https://api.anthropic.com/v1/messages');
  assert.strictEqual(calls[0].headers['x-api-key'], 'k-test');
  assert.ok(calls[0].headers['anthropic-version']);
  assert.strictEqual(calls[0].body.model, 'claude-haiku-5-5');
  assert.ok(calls[0].body.system.length > 0);
  assert.deepStrictEqual(calls[0].body.messages, [{ role: 'user', content: 'PROMPT' }]);
});

test('the Anthropic adapter repairs a non-JSON answer once', async () => {
  let n = 0;
  const adapter = createAnthropicAdapter({ getKey: async () => 'k', timeoutMs: 5000 });
  const result = await withFetch(async () => {
    n += 1;
    return anthropicReply(n === 1 ? 'Sure! Here you go.' : '{"answer":"Fixed."}');
  }, () => adapter.chat({ prompt: 'P', model: 'claude-opus-5-5' }));
  assert.strictEqual(n, 2);
  assert.deepStrictEqual(result.data, { answer: 'Fixed.' });
});

test('a cut-off Anthropic answer fails clearly instead of being re-asked', async () => {
  let n = 0;
  const adapter = createAnthropicAdapter({ getKey: async () => 'k', timeoutMs: 5000 });
  await withFetch(async () => { n += 1; return anthropicReply('{"answer":"Very long', { stopReason: 'max_tokens' }); }, () =>
    assert.rejects(adapter.chat({ prompt: 'P', model: 'claude-opus-5-5' }),
      error => error.llmCode === LLM_ERROR.INVALID_OUTPUT && /cut off/.test(error.message) && error.retryable === false));
  assert.strictEqual(n, 1);
});

test('an Anthropic error event mid-stream becomes a typed provider error', async () => {
  const adapter = createAnthropicAdapter({ getKey: async () => 'k', timeoutMs: 5000 });
  const wire = `event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } })}\n\n`;
  await withFetch(async () => ({ ok: true, status: 200, body: (async function* () { yield Buffer.from(wire); })() }), () =>
    assert.rejects(adapter.chat({ prompt: 'P', model: 'claude-opus-5-5' }),
      error => error.llmCode === LLM_ERROR.PROVIDER_UNAVAILABLE && error.message === 'Overloaded'));
});

test('a provider timeout is reported once, not retried', async () => {
  let n = 0;
  const abortError = Object.assign(new Error('aborted'), { name: 'AbortError' });
  await withoutKeyEnv(() => withFetch(async () => { n += 1; throw abortError; }, () =>
    assert.rejects(service().chat({ providerId: 'anthropic', meeting, history: [], question: 'Hi?' }),
      error => error.llmCode === LLM_ERROR.TIMEOUT)));
  assert.strictEqual(n, 1);
});

test('Codex answers chat questions against the chat schema', async () => {
  let args = null;
  const adapter = createCodexAdapter({
    runProcess: async (_bin, processArgs) => { args = processArgs; return { code: 0, stdout: '{"answer":"From Codex."}', stderr: '' }; },
    resolveCodexBinary: () => 'codex',
    summarySchemaFile: '/s.json',
    titleSchemaFile: '/t.json',
    chatSchemaFile: '/chat.json',
    timeoutMs: 5000
  });
  const result = await adapter.chat({ prompt: 'P' });
  assert.deepStrictEqual(result.data, { answer: 'From Codex.' });
  assert.strictEqual(args[args.indexOf('--output-schema') + 1], '/chat.json');
});

test('the service answers with chat provenance and sends the question with the transcript', async () => {
  let sentPrompt = '';
  const result = await withoutKeyEnv(() => withFetch(async (_url, init) => {
    sentPrompt = JSON.parse(init.body).messages[0].content;
    return anthropicReply('{"answer":"Minh sends it by Friday."}');
  }, () => service().chat({
    providerId: 'anthropic',
    meeting,
    history: [{ role: 'user', content: 'Earlier question' }, { role: 'assistant', content: 'Earlier answer' }],
    question: 'Who sends the vendor list?'
  })));

  assert.deepStrictEqual(result.data, { answer: 'Minh sends it by Friday.' });
  assert.strictEqual(result.generation.provider, 'anthropic');
  assert.strictEqual(result.generation.model, 'claude-opus-5-5');
  assert.strictEqual(result.generation.promptVersion, CHAT_PROMPT_VERSION);
  assert.strictEqual(result.generation.inputTokens, 321);
  assert.ok(sentPrompt.includes('We approve 50 million for the Q1 campaign.'));
  assert.ok(sentPrompt.includes('User: Earlier question\n\nAssistant: Earlier answer'));
  assert.ok(sentPrompt.trimEnd().endsWith('Who sends the vendor list?'));
});

test('a transcript too long for the model fails clearly without calling the provider', async () => {
  const longMeeting = {
    ...meeting,
    transcript: Array.from({ length: 300 }, (_, i) => ({ time: i, speaker: 'Lan', text: 'x'.repeat(2000) }))
  };
  let called = false;
  await withoutKeyEnv(() => withFetch(async () => { called = true; return anthropicReply('{}'); }, async () => {
    await assert.rejects(
      service().chat({ providerId: 'deepseek', meeting: longMeeting, history: [], question: 'Summary?' }),
      error => error.llmCode === LLM_ERROR.CONTEXT_TOO_LARGE && error.provider === 'deepseek'
    );
  }));
  assert.strictEqual(called, false);
});

test('a missing key is a typed auth error, not a crash', async () => {
  const llm = service({ secretStore: { read: async () => '', write: async () => {}, remove: async () => {} } });
  await withoutKeyEnv(() => assert.rejects(
    llm.chat({ providerId: 'anthropic', meeting, history: [], question: 'Hi?' }),
    error => error.llmCode === LLM_ERROR.AUTH_REQUIRED && error.provider === 'anthropic'
  ));
});

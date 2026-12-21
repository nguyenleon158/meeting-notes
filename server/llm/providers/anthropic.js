/* ============================================
   MeetNote AI — Anthropic (Claude) adapter
   Anthropic Messages API. JSON output is driven by the
   shared system instruction + repair loop (the Messages
   API has no JSON-mode flag). Endpoint host is a fixed
   constant (no client-supplied base URL) to avoid SSRF.
   ============================================ */

const { LLM_ERROR, llmError, normalizeSummary, normalizeTitle, normalizeChat, withRepair } = require('../contracts');
const { SYSTEM_INSTRUCTION } = require('../prompts');
const { postJson, postJsonStream, httpErrorFor } = require('./api-helpers');

const ENDPOINT = 'https://api.anthropic.com/v1/messages';
const API_VERSION = '2023-06-01';
// Output cap per request. Thinking tokens (on by default for the Claude 5
// family) count against this, and a detailed Ask AI answer over a long
// meeting can run to many thousands of tokens — keep headroom.
const MAX_OUTPUT_TOKENS = 32000;
// Replies are streamed so a long answer is not cut off by a fixed deadline;
// the call fails only if the stream goes silent this long.
const STREAM_IDLE_TIMEOUT_MS = 3 * 60 * 1000;

// Server-owned allowlist. Client-supplied model ids are validated against this.
const MODELS = [
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', contextWindow: 1_000_000 },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', contextWindow: 1_000_000 },
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', contextWindow: 1_000_000 }
];

/**
 * @param {object} deps
 * @param {() => Promise<string>} deps.getKey resolves the API key (env or Keychain)
 * @param {number} deps.timeoutMs per-request timeout
 */
function createAnthropicAdapter(deps) {
  const { getKey, timeoutMs } = deps;
  const id = 'anthropic';

  function modelSpec(modelId) {
    return MODELS.find(model => model.id === modelId) || MODELS[0];
  }

  async function requireKey() {
    const key = (await getKey()) || '';
    if (!key) throw llmError(LLM_ERROR.AUTH_REQUIRED, 'Anthropic API key is not configured.', { provider: id });
    return key;
  }

  async function getStatus() {
    const configured = Boolean(await getKey());
    return {
      configured,
      available: configured,
      state: configured ? 'ready' : 'setup_required',
      message: configured ? 'Anthropic API key is configured.' : 'Add an Anthropic API key to enable this provider.'
    };
  }

  function listModels() {
    return MODELS.map(({ id: modelId, label }) => ({ id: modelId, label }));
  }

  function getModelSpec(model) {
    return modelSpec(model);
  }

  // Shared call path for summary + title on an already-built prompt.
  // Returns { data, usage, model }. Budget is enforced by the service.
  async function run({ prompt, model, normalize }) {
    const key = await requireKey();
    const spec = modelSpec(model);

    const usage = { inputTokens: 0, outputTokens: 0 };
    const callModel = async repairHint => {
      const messages = [{ role: 'user', content: prompt }];
      if (repairHint) messages.push({ role: 'user', content: repairHint });

      let text = '';
      let stopReason = '';
      let streamError = null;
      const response = await postJsonStream(ENDPOINT, {
        headers: { 'x-api-key': key, 'anthropic-version': API_VERSION },
        body: {
          model: spec.id,
          max_tokens: MAX_OUTPUT_TOKENS,
          system: SYSTEM_INSTRUCTION,
          messages,
          stream: true
        },
        timeoutMs,
        idleTimeoutMs: STREAM_IDLE_TIMEOUT_MS,
        provider: id,
        onEvent: event => {
          if (event?.type === 'message_start') {
            usage.inputTokens = Number(event.message?.usage?.input_tokens) || 0;
            usage.outputTokens = Number(event.message?.usage?.output_tokens) || 0;
          } else if (event?.type === 'content_block_delta' && event.delta?.type === 'text_delta') {
            text += event.delta.text || '';
          } else if (event?.type === 'message_delta') {
            stopReason = event.delta?.stop_reason || stopReason;
            if (event.usage?.output_tokens != null) usage.outputTokens = Number(event.usage.output_tokens) || 0;
          } else if (event?.type === 'error') {
            streamError = event.error || {};
          }
        }
      });
      if (!response.ok) throw await httpErrorFor(response, id, body => body?.error?.message);
      if (streamError) {
        // Mid-stream errors (e.g. overloaded) arrive as an SSE event after a 200.
        const rateLimited = streamError.type === 'rate_limit_error';
        throw llmError(rateLimited ? LLM_ERROR.RATE_LIMITED : LLM_ERROR.PROVIDER_UNAVAILABLE,
          streamError.message || 'The provider stopped the response.', { provider: id });
      }
      if (stopReason === 'max_tokens') {
        // A cut-off JSON answer cannot be repaired by asking again.
        throw llmError(LLM_ERROR.INVALID_OUTPUT,
          'The answer was too long and got cut off. Ask for a narrower or shorter answer.',
          { provider: id, retryable: false });
      }
      return text;
    };

    const data = await withRepair(callModel, raw => normalize(raw, id), id);
    return { data, usage, model: spec.id };
  }

  async function testConnection() {
    // Minimal, cheap round trip to verify the key works.
    const key = await requireKey();
    const response = await postJson(ENDPOINT, {
      headers: { 'x-api-key': key, 'anthropic-version': API_VERSION },
      body: { model: MODELS[0].id, max_tokens: 16, messages: [{ role: 'user', content: 'ping' }] },
      timeoutMs,
      provider: id
    });
    if (!response.ok) throw await httpErrorFor(response, id, body => body?.error?.message);
    return { ok: true, message: 'Anthropic connection succeeded.' };
  }

  return {
    id,
    name: 'Anthropic Claude',
    kind: 'api',
    needsKey: true,
    getStatus,
    listModels,
    getModelSpec,
    testConnection,
    summarize: ({ prompt, model }) => run({ prompt, model, normalize: normalizeSummary }),
    title: ({ prompt, model }) => run({ prompt, model, normalize: normalizeTitle }),
    chat: ({ prompt, model }) => run({ prompt, model, normalize: normalizeChat })
  };
}

module.exports = { createAnthropicAdapter, MODELS };

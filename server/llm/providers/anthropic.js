/* ============================================
   MeetNote AI — Anthropic (Claude) adapter
   Anthropic Messages API. JSON output is driven by the
   shared system instruction + repair loop (the Messages
   API has no JSON-mode flag). Endpoint host is a fixed
   constant (no client-supplied base URL) to avoid SSRF.
   ============================================ */

const { LLM_ERROR, llmError, normalizeSummary, normalizeTitle, normalizeChat, withRepair } = require('../contracts');
const { SYSTEM_INSTRUCTION } = require('../prompts');
const { postJson, httpErrorFor } = require('./api-helpers');

const ENDPOINT = 'https://api.anthropic.com/v1/messages';
const API_VERSION = '2023-06-01';
// Output cap per request. Summaries are small, but thinking tokens (on by
// default for the Claude 5 family) count against this — keep headroom.
const MAX_OUTPUT_TOKENS = 16000;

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

    let usage = {};
    const callModel = async repairHint => {
      const messages = [{ role: 'user', content: prompt }];
      if (repairHint) messages.push({ role: 'user', content: repairHint });

      const response = await postJson(ENDPOINT, {
        headers: { 'x-api-key': key, 'anthropic-version': API_VERSION },
        body: {
          model: spec.id,
          max_tokens: MAX_OUTPUT_TOKENS,
          system: SYSTEM_INSTRUCTION,
          messages
        },
        timeoutMs,
        provider: id
      });
      if (!response.ok) throw await httpErrorFor(response, id, body => body?.error?.message);

      const body = await response.json().catch(() => ({}));
      usage = {
        inputTokens: Number(body?.usage?.input_tokens) || 0,
        outputTokens: Number(body?.usage?.output_tokens) || 0
      };
      const blocks = Array.isArray(body?.content) ? body.content : [];
      return blocks.filter(block => block?.type === 'text').map(block => block?.text || '').join('');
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

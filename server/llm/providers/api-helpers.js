/* ============================================
   MeetNote AI — shared API adapter helpers
   fetch with timeout/AbortController and a common
   HTTP-status → typed-LLM-error mapping.
   ============================================ */

const { LLM_ERROR, llmError } = require('../contracts');

/**
 * POST JSON with an enforced timeout. Network/abort failures become typed
 * TIMEOUT / PROVIDER_UNAVAILABLE errors so callers never leak raw fetch errors.
 */
async function postJson(url, { headers, body, timeoutMs, provider }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(headers || {}) },
      body: JSON.stringify(body),
      signal: controller.signal
    });
  } catch (error) {
    if (error.name === 'AbortError') {
      throw llmError(LLM_ERROR.TIMEOUT, 'The request to the provider timed out.', { provider });
    }
    throw llmError(LLM_ERROR.PROVIDER_UNAVAILABLE, 'Could not reach the provider.', { provider });
  } finally {
    clearTimeout(timer);
  }
  return response;
}

/**
 * Map a non-OK HTTP response to a typed error. Reads the body for a message.
 * @param {Response} response
 * @param {string} provider
 * @param {(body:object)=>string} [extractMessage] provider-specific message reader
 */
async function httpErrorFor(response, provider, extractMessage) {
  const body = await response.json().catch(() => ({}));
  const message = (extractMessage ? extractMessage(body) : '') ||
    `The provider request failed (${response.status}).`;

  if (response.status === 401 || response.status === 403) {
    return llmError(LLM_ERROR.AUTH_INVALID, 'The provider rejected the API key.', { provider });
  }
  if (response.status === 429) {
    return llmError(LLM_ERROR.RATE_LIMITED, 'The provider rate limit was reached. Try again shortly.', { provider });
  }
  if (response.status === 408 || response.status === 504) {
    return llmError(LLM_ERROR.TIMEOUT, 'The provider timed out.', { provider });
  }
  if (response.status >= 500) {
    return llmError(LLM_ERROR.PROVIDER_UNAVAILABLE, message, { provider });
  }
  return llmError(LLM_ERROR.PROVIDER_UNAVAILABLE, message, { provider, statusCode: 502 });
}

/**
 * POST JSON and read a Server-Sent Events reply, calling `onEvent` with each
 * parsed `data:` payload. Long answers stay alive as long as bytes keep
 * arriving: the call fails only when the stream goes quiet for `idleTimeoutMs`
 * or the whole call passes `timeoutMs`. A non-OK response is returned unread
 * so the caller can map it with httpErrorFor.
 */
async function postJsonStream(url, { headers, body, timeoutMs, idleTimeoutMs, provider, onEvent }) {
  const controller = new AbortController();
  const totalTimer = setTimeout(() => controller.abort(), timeoutMs);
  let idleTimer = null;
  const touch = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => controller.abort(), idleTimeoutMs || timeoutMs);
  };
  const fail = error => {
    if (error?.llmCode) return error;
    if (error?.name === 'AbortError') {
      return llmError(LLM_ERROR.TIMEOUT, 'The request to the provider timed out.', { provider });
    }
    return llmError(LLM_ERROR.PROVIDER_UNAVAILABLE, 'Could not reach the provider.', { provider });
  };

  try {
    touch();
    let response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream', ...(headers || {}) },
        body: JSON.stringify(body),
        signal: controller.signal
      });
    } catch (error) {
      throw fail(error);
    }
    if (!response.ok) return response;

    const decoder = new TextDecoder();
    let buffer = '';
    const flush = chunk => {
      const data = chunk.split(/\r?\n/)
        .filter(line => line.startsWith('data:'))
        .map(line => line.slice(5).trimStart())
        .join('\n');
      if (!data || data === '[DONE]') return;
      let event;
      try { event = JSON.parse(data); } catch { return; }
      onEvent(event);
    };

    try {
      for await (const part of response.body) {
        touch();
        buffer += decoder.decode(part, { stream: true });
        let boundary;
        while ((boundary = buffer.search(/\r?\n\r?\n/)) !== -1) {
          flush(buffer.slice(0, boundary));
          buffer = buffer.slice(boundary).replace(/^\r?\n\r?\n/, '');
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) flush(buffer);
    } catch (error) {
      throw fail(error);
    }
    return response;
  } finally {
    clearTimeout(totalTimer);
    clearTimeout(idleTimer);
  }
}

module.exports = { postJson, postJsonStream, httpErrorFor };

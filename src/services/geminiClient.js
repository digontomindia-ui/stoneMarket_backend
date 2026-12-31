const { GoogleGenAI } = require('@google/genai');
const AppConfig = require('../models/AppConfig');

const DEFAULT_MODEL = 'gemini-helium';
const DEFAULT_FALLBACK_MODEL = 'gemini-3.8-flash';
const RETRY_DELAY_MS = 600;
const MIN_ATTEMPT_MS = 3000;

/**
 * Error with a stable code. `message` is safe to show to app users;
 * `detail` is the provider's own text and belongs in server logs only.
 */
class GeminiError extends Error {
  constructor(code, message, { httpStatus = 503, detail = '' } = {}) {
    super(message);
    this.name = 'GeminiError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.detail = detail;
  }
}

const BUSY_MESSAGE = 'AI analysis is busy right now. Please try again in a moment.';
const UNAVAILABLE_MESSAGE = 'AI analysis is temporarily unavailable. Please try again later.';

function isConfiguredKey(key) {
  return typeof key === 'string' && key.trim().length > 0 && !key.trim().startsWith('your_');
}

/** Admin panel key wins; the environment variable is the fallback. */
async function getGeminiKey() {
  try {
    const config = await AppConfig.findOne({ key: 'global_config' }).lean();
    const dbKey = config?.api_keys?.gemini_api_key;
    if (isConfiguredKey(dbKey)) return dbKey.trim();
  } catch (err) {
    console.warn('[Gemini] Could not read key from AppConfig:', err.message);
  }
  return isConfiguredKey(process.env.GEMINI_API_KEY) ? process.env.GEMINI_API_KEY.trim() : '';
}

function getModels() {
  const primary = process.env.GEMINI_MODEL || DEFAULT_MODEL;
  const fallback = process.env.GEMINI_FALLBACK_MODEL || DEFAULT_FALLBACK_MODEL;
  return [...new Set([primary, fallback])];
}

/** Network errors hide the real reason (DNS, refused, reset) a few causes deep. */
function rootCause(err) {
  let current = err;
  for (let depth = 0; depth < 5 && current?.cause; depth += 1) current = current.cause;
  return current === err ? '' : ` (cause: ${current?.code || current?.message || current})`;
}

function classifyError(err) {
  if (err instanceof GeminiError) return err;
  const status = Number(err?.status || err?.statusCode || err?.code) || 0;
  const detail = `${status || err?.name || 'error'}: ${err?.message || err}${rootCause(err)}`;

  if (status === 401 || status === 403 || /api[ _]key/i.test(err?.message || '')) {
    return new GeminiError('GEMINI_KEY_REJECTED', UNAVAILABLE_MESSAGE, { detail });
  }
  if (status === 404) return new GeminiError('GEMINI_MODEL_NOT_FOUND', UNAVAILABLE_MESSAGE, { detail });
  if (status === 429) return new GeminiError('GEMINI_QUOTA_EXCEEDED', BUSY_MESSAGE, { detail });
  if (status >= 400 && status < 500 && status !== 408) {
    return new GeminiError('GEMINI_BAD_REQUEST', UNAVAILABLE_MESSAGE, { detail });
  }
  if (status === 408 || /timeout|timed out|abort/i.test(`${err?.name} ${err?.message}`)) {
    return new GeminiError('GEMINI_TIMEOUT', BUSY_MESSAGE, { detail });
  }
  return new GeminiError('GEMINI_UNAVAILABLE', BUSY_MESSAGE, { detail });
}

function parseJson(text) {
  const cleaned = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    const value = JSON.parse(cleaned);
    return value && typeof value === 'object' ? value : null;
  } catch (err) {
    return null;
  }
}

/**
 * Send text/image parts to Gemini and return JSON that follows `schema`.
 * Retries once per model on temporary failures, then moves to the fallback
 * model, and never runs past `deadlineMs` in total.
 */
async function generateJson({ input, schema, thinkingLevel = 'low', deadlineMs = 40000 }) {
  const apiKey = await getGeminiKey();
  if (!apiKey) {
    console.error('[Gemini] No API key set (admin settings or GEMINI_API_KEY)');
    throw new GeminiError('GEMINI_KEY_MISSING', UNAVAILABLE_MESSAGE);
  }

  const ai = new GoogleGenAI({ apiKey });
  const deadline = Date.now() + deadlineMs;
  let lastError = null;

  for (const model of getModels()) {
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const remaining = deadline - Date.now();
      if (remaining < MIN_ATTEMPT_MS) {
        throw lastError || new GeminiError('GEMINI_TIMEOUT', BUSY_MESSAGE);
      }
      try {
        const interaction = await ai.interactions.create(
          {
            model,
            store: false,
            input,
            generation_config: { thinking_level: thinkingLevel },
            response_format: { type: 'text', mime_type: 'application/json', schema }
          },
          { timeout_ms: remaining, retries: { strategy: 'none' } }
        );
        const data = parseJson(interaction?.output_text);
        if (data) return { data, model };
        throw new GeminiError('GEMINI_BAD_RESPONSE', BUSY_MESSAGE, { detail: 'Response was not valid JSON' });
      } catch (err) {
        lastError = classifyError(err);
        console.error(`[Gemini] ${lastError.code} model=${model} attempt=${attempt} ${lastError.detail}`);
        // The same key fails on every model, so stop here.
        if (lastError.code === 'GEMINI_KEY_REJECTED') throw lastError;
        // Repeating an invalid request or unknown model cannot help; try the next model.
        if (['GEMINI_MODEL_NOT_FOUND', 'GEMINI_BAD_REQUEST'].includes(lastError.code)) break;
        if (attempt === 1) await new Promise(resolve => setTimeout(resolve, RETRY_DELAY_MS));
      }
    }
  }
  throw lastError;
}

module.exports = { generateJson, GeminiError };

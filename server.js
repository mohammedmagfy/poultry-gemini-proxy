'use strict';

// Small Gemini proxy: keeps the API key on the server so the Android app can
// ship without one. No message content is stored or logged anywhere.

const express = require('express');

const PORT = process.env.PORT || 10000;
const GEMINI_KEY = process.env.GEMINI_KEY || '';
const DEFAULT_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
const ALLOWED_MODELS = (process.env.ALLOWED_MODELS || DEFAULT_MODEL)
  .split(',')
  .map((m) => m.trim())
  .filter(Boolean);
const API_BASE = process.env.GEMINI_API_BASE || 'https://generativelanguage.googleapis.com/v1beta/models';

const MAX_BODY = '64kb';
const MAX_MESSAGES = 24;
const MAX_CHARS_PER_MESSAGE = 8000;
const MAX_TOTAL_CHARS = 24000;
const UPSTREAM_TIMEOUT_MS = 45000;

const RATE_LIMIT = 60;
const RATE_WINDOW_MS = 60 * 1000;

const app = express();
app.set('trust proxy', true);
app.disable('x-powered-by');
app.use(express.json({ limit: MAX_BODY }));

// Open CORS so an Android WebView (file:// or any origin) can call it.
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Max-Age', '86400');
  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
});

// In-memory per-IP rate limit (20 requests / minute). Nothing is persisted.
const hits = new Map();
function rateLimit(req, res, next) {
  const now = Date.now();
  const ip = req.ip || 'unknown';
  const rec = hits.get(ip);
  if (!rec || now - rec.start >= RATE_WINDOW_MS) {
    hits.set(ip, { start: now, count: 1 });
    return next();
  }
  rec.count += 1;
  if (rec.count > RATE_LIMIT) {
    res.setHeader('Retry-After', String(Math.ceil((RATE_WINDOW_MS - (now - rec.start)) / 1000)));
    return res.status(429).json({
      error: 'rate_limited',
      message: 'Too many requests from this address. Try again in a minute.',
    });
  }
  next();
}
setInterval(() => {
  const now = Date.now();
  for (const [ip, rec] of hits) {
    if (now - rec.start >= RATE_WINDOW_MS * 5) hits.delete(ip);
  }
}, 60 * 1000).unref();

app.get('/health', (req, res) => {
  res.json({ ok: true, keyConfigured: Boolean(GEMINI_KEY), model: DEFAULT_MODEL });
});

app.get('/', (req, res) => {
  res.json({ ok: true, service: 'gemini-proxy', endpoints: ['GET /health', 'POST /chat'] });
});

app.post('/chat', rateLimit, async (req, res) => {
  try {
    if (!GEMINI_KEY) {
      return res.status(503).json({
        error: 'not_configured',
        message: 'The server has no GEMINI_KEY set.',
      });
    }

    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({ error: 'bad_request', message: 'A JSON object body is required.' });
    }

    // Two accepted request shapes:
    //  1. { messages: [{role, content}] }                     -> simple shape
    //  2. { contents: [{role, parts:[{text}]}], ... }          -> native Gemini shape
    let contents;
    let systemInstruction = null;
    let native = false;

    if (Array.isArray(body.contents)) {
      native = true;
      const built = buildFromContents(body.contents);
      if (built.error) return res.status(built.status).json({ error: built.error, message: built.message });
      contents = built.contents;
      if (body.systemInstruction && typeof body.systemInstruction === 'object') {
        systemInstruction = body.systemInstruction;
      }
    } else if (Array.isArray(body.messages)) {
      const built = buildFromMessages(body.messages);
      if (built.error) return res.status(built.status).json({ error: built.error, message: built.message });
      contents = built.contents;
      systemInstruction = built.systemInstruction;
    } else {
      return res.status(400).json({
        error: 'bad_request',
        message: 'Send either messages:[{role,content}] or contents:[{role,parts:[{text}]}].',
      });
    }

    if (contents.length === 0) {
      return res.status(400).json({ error: 'bad_request', message: 'At least one user message is required.' });
    }
    if (contents[contents.length - 1].role === 'model') {
      return res.status(400).json({
        error: 'bad_request',
        message: 'The last message must have role "user".',
      });
    }

    const requested = typeof body.model === 'string' ? body.model.trim() : '';
    const model = ALLOWED_MODELS.includes(requested) ? requested : DEFAULT_MODEL;

    const payload = { contents: contents };
    if (systemInstruction) payload.systemInstruction = systemInstruction;
    // Pass generationConfig through on the native shape (sampling params the model
    // ignores are harmless; thinking levels and response schema are useful).
    if (native && body.generationConfig && typeof body.generationConfig === 'object') {
      payload.generationConfig = body.generationConfig;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
    let upstream;
    try {
      upstream = await fetch(
        API_BASE + '/' + encodeURIComponent(model) + ':generateContent',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': GEMINI_KEY,
          },
          body: JSON.stringify(payload),
          signal: controller.signal,
        }
      );
    } finally {
      clearTimeout(timer);
    }

    if (!upstream.ok) {
      let detail = '';
      try {
        const j = await upstream.json();
        if (j && j.error && typeof j.error.message === 'string') detail = j.error.message;
      } catch (e) {
        // ignore unparseable upstream error
      }
      return res.status(502).json({
        error: 'upstream_error',
        status: upstream.status,
        message: detail ? detail.slice(0, 300) : 'The AI service refused the request.',
      });
    }

    const data = await upstream.json();
    const candidate = data && data.candidates && data.candidates[0];
    const parts = (candidate && candidate.content && candidate.content.parts) || [];
    const text = parts.map((p) => (p && typeof p.text === 'string' ? p.text : '')).join('').trim();

    if (!text) {
      return res.status(502).json({
        error: 'empty_response',
        message: 'The model returned no text.',
        finishReason: (candidate && candidate.finishReason) || null,
      });
    }

    // Both shapes in one response: {text} for simple clients, and the native
    // candidates/usageMetadata for clients that already speak Gemini.
    const out = { text: text, model: model };
    if (data && Array.isArray(data.candidates)) out.candidates = data.candidates;
    if (data && data.usageMetadata) out.usageMetadata = data.usageMetadata;
    if (data && data.promptFeedback) out.promptFeedback = data.promptFeedback;
    res.json(out);
  } catch (err) {
    if (err && err.name === 'AbortError') {
      return res.status(504).json({ error: 'upstream_timeout', message: 'The AI service took too long to answer.' });
    }
    return res.status(500).json({ error: 'server_error', message: 'Unexpected server error.' });
  }
});

// {messages:[{role, content}]} -> Gemini contents
function buildFromMessages(raw) {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { status: 400, error: 'bad_request', message: 'messages must be a non-empty array.' };
  }
  if (raw.length > MAX_MESSAGES) {
    return { status: 413, error: 'too_many_messages', message: 'At most ' + MAX_MESSAGES + ' messages per request.' };
  }
  const contents = [];
  let systemInstruction = null;
  let totalChars = 0;
  for (const m of raw) {
    if (!m || typeof m !== 'object') {
      return { status: 400, error: 'bad_request', message: 'Each message must be an object with role and content.' };
    }
    const role = String(m.role || 'user').toLowerCase();
    const content = typeof m.content === 'string' ? m.content : '';
    if (!content.trim()) {
      return { status: 400, error: 'bad_request', message: 'Each message needs non-empty content.' };
    }
    if (content.length > MAX_CHARS_PER_MESSAGE) {
      return { status: 413, error: 'message_too_long', message: 'A message is over ' + MAX_CHARS_PER_MESSAGE + ' characters.' };
    }
    totalChars += content.length;
    if (totalChars > MAX_TOTAL_CHARS) {
      return { status: 413, error: 'conversation_too_long', message: 'The whole conversation is over ' + MAX_TOTAL_CHARS + ' characters.' };
    }
    if (role === 'system') {
      systemInstruction = { parts: [{ text: content }] };
      continue;
    }
    contents.push({
      role: role === 'assistant' || role === 'model' ? 'model' : 'user',
      parts: [{ text: content }],
    });
  }
  return { contents: contents, systemInstruction: systemInstruction };
}

// Native Gemini {contents:[{role, parts:[{text}]}]} -> validated contents (text only)
function buildFromContents(raw) {
  if (raw.length === 0) {
    return { status: 400, error: 'bad_request', message: 'contents must be a non-empty array.' };
  }
  if (raw.length > MAX_MESSAGES) {
    return { status: 413, error: 'too_many_messages', message: 'At most ' + MAX_MESSAGES + ' messages per request.' };
  }
  const contents = [];
  let totalChars = 0;
  for (const c of raw) {
    if (!c || typeof c !== 'object' || !Array.isArray(c.parts) || c.parts.length === 0) {
      return { status: 400, error: 'bad_request', message: 'Each content needs a non-empty parts array.' };
    }
    const parts = [];
    for (const p of c.parts) {
      if (!p || typeof p !== 'object' || typeof p.text !== 'string') {
        return { status: 400, error: 'unsupported_part', message: 'Only text parts are supported.' };
      }
      if (!p.text.trim()) {
        return { status: 400, error: 'bad_request', message: 'A part has empty text.' };
      }
      if (p.text.length > MAX_CHARS_PER_MESSAGE) {
        return { status: 413, error: 'message_too_long', message: 'A message is over ' + MAX_CHARS_PER_MESSAGE + ' characters.' };
      }
      totalChars += p.text.length;
      if (totalChars > MAX_TOTAL_CHARS) {
        return { status: 413, error: 'conversation_too_long', message: 'The whole conversation is over ' + MAX_TOTAL_CHARS + ' characters.' };
      }
      parts.push({ text: p.text });
    }
    const role = String(c.role || 'user').toLowerCase();
    contents.push({ role: role === 'model' || role === 'assistant' ? 'model' : 'user', parts: parts });
  }
  return { contents: contents };
}

// Body-parser and other errors come back as JSON, never as an HTML stack page.
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'body_too_large', message: 'Request body is too large.' });
  }
  if (err && (err.type === 'entity.parse.failed' || err instanceof SyntaxError)) {
    return res.status(400).json({ error: 'bad_json', message: 'Body is not valid JSON.' });
  }
  return res.status(500).json({ error: 'server_error', message: 'Unexpected server error.' });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log('gemini-proxy listening on port ' + PORT + ' (model ' + DEFAULT_MODEL + ', key ' + (GEMINI_KEY ? 'set' : 'MISSING') + ')');
});

# gemini-proxy

A tiny Node/Express proxy that keeps a Gemini API key on the server, so the
"Poultry Feasibility" Android app can use AI without the key being inside the
APK. No conversation is stored, and no message content is logged.

## Endpoints

### `GET /health`

```json
{ "ok": true, "keyConfigured": true, "model": "gemini-3.5-flash-lite" }
```

`keyConfigured` is false when the `GEMINI_KEY` environment variable is missing.

### `POST /chat`

Two request shapes are accepted.

Simple shape:

```json
{
  "messages": [
    { "role": "system", "content": "You are a poultry farming assistant." },
    { "role": "user", "content": "How much feed for 100 broilers?" }
  ],
  "model": "gemini-3.5-flash-lite"
}
```

Native Gemini shape (same body the Gemini API itself takes, text parts only):

```json
{
  "contents": [
    { "role": "user", "parts": [{ "text": "How much feed for 100 broilers?" }] }
  ]
}
```

Response carries both shapes:

```json
{
  "text": "...",
  "model": "gemini-3.5-flash-lite",
  "candidates": [ { "content": { "parts": [{ "text": "..." }] }, "finishReason": "STOP" } ],
  "usageMetadata": { "...": "..." }
}
```

`text` is for simple clients; `candidates` and `usageMetadata` are passed through
from Gemini unchanged, so a client that already speaks Gemini only has to change
its URL and stop sending its own key.

- `messages` (or `contents`) is required: 1 to 24 items, each `{role, content}`
  or `{role, parts:[{text}]}`.
- Roles: `user`, `assistant` (or `model`), and `system` (sent as Gemini
  system instructions). The last message must be from the user.
- Limits: 8,000 characters per message, 24,000 characters per request,
  64 KB JSON body.
- `model` is optional. Only models in `ALLOWED_MODELS` are accepted; anything
  else falls back to the default model.
- Errors return `{ "error": "...", "message": "..." }` with a 4xx or 5xx status.

## Environment variables

| Name             | Required | Default                 | Meaning                                        |
| ---------------- | -------- | ----------------------- | ---------------------------------------------- |
| `GEMINI_KEY`     | yes      | none                    | Gemini API key. Never commit it.               |
| `GEMINI_MODEL`   | no       | `gemini-3.5-flash-lite` | Default model.                                 |
| `ALLOWED_MODELS` | no       | value of `GEMINI_MODEL` | Comma-separated allow list for the `model` field |
| `PORT`           | no       | `10000`                 | Set automatically by Render.                   |
| `GEMINI_API_BASE`| no       | Google's v1beta URL     | Only for tests against a mock server.          |

## Rate limit

60 requests per minute per IP address, counted in memory and reset every
minute. Extra requests get HTTP 429 with a `Retry-After` header.

## CORS

`Access-Control-Allow-Origin: *` on every response, and `OPTIONS` preflight
returns 204, so an Android WebView can call the API from any origin.

## Local run

```bash
npm install
GEMINI_KEY=your-key npm start
curl http://localhost:10000/health
```

## Deploy on Render

1. New > Web Service, connect this repository (public repo URL works).
2. Runtime: Node. Build command: `npm install`. Start command: `npm start`.
3. Plan: Free. Health check path: `/health`.
4. Environment: add `GEMINI_KEY` (secret) and optionally `GEMINI_MODEL`.
5. Deploy, then open `https://<service>.onrender.com/health`.

Render's free plan sleeps after 15 minutes of inactivity; the first request
after a sleep can take about a minute.

# @agenttrace/web

The AgentTrace trace viewer: React, TypeScript and Vite, with React Router,
TanStack Query and Tailwind CSS.

## Develop

Start the server (`npm run dev` from the root, port 4000), then:

```bash
npm run dev:web        # from the root: Vite on http://localhost:5173
```

Vite proxies `/v1` and `/health` to `http://localhost:4000` (set
`AGENTTRACE_DEV_API_URL` to point it elsewhere), so the page and the API
share an origin and no CORS setup is needed. Connect with the default
server URL, which is the page's own origin.

```bash
npm test -w @agenttrace/web        # Vitest + Testing Library
npm run build -w @agenttrace/web   # production build in packages/web/dist
```

`npm start` from the root serves that build at http://localhost:4000. The
Playwright smoke test is in `e2e/`; the root README says how to run it.

| Path | Contents |
| --- | --- |
| `src/api/` | The API client (errors by kind: unauthorized, not found, network) and TanStack Query hooks |
| `src/connection/` | The key's storage and the Connect state; a 401 anywhere disconnects |
| `src/pages/` | Connect, the trace list and the trace detail |
| `src/components/` | The span tree and waterfall, span panel, transcript view and JSON tree |
| `src/lib/` | Pure logic: formatting, waterfall maths, tree flattening, transcript parsing |

## The API key lives in browser storage

The Connect screen checks the key with `GET /v1/traces?limit=1` and then
keeps it in this browser's `localStorage`, so a reload does not ask again.
**Disconnect** removes it, and so does any request the server answers with
401 (for example after the key is revoked).

Anything that runs in the page can read `localStorage`. That is why two
rules are not negotiable here:

- **Every payload is rendered as text.** Agent inputs and outputs are
  untrusted: they can hold whatever a user or a model wrote. The UI never
  uses `dangerouslySetInnerHTML` and never renders Markdown or HTML from
  LLM output, so a payload like `<img src=x onerror=alert(1)>` shows up as
  those characters.
- **The key goes only in the `Authorization` header.** It is never put in
  a URL, a log line or an error message.

The server adds defence in depth when it serves the built UI: a
Content-Security-Policy that allows only same-origin scripts, styles and
connections, so injected markup could neither run nor send the key
elsewhere.

# MCP client compatibility (0.7)

Tasks 44 and 53 ask for traces from a live Grok Bot connector and a live ChatGPT developer-mode connector. This environment cannot open those clients, and the server is not deployed. The answers below are the server's choices, which already work either way. Real traces replace the synthetic fixtures in `tests/fixtures/clients/` after a test-instance deploy.

`tests/fixtures/clients/grok-bot.json` and `tests/fixtures/clients/chatgpt.json` are marked `"captured": false`. They are not observations.

## Grok Bot (unverified until a live run)

| Point | This build |
|---|---|
| Protocol revision sent | Unknown. The server accepts 2024-11-05, 2025-03-26, 2025-06-18, 2025-11-25 and 2026-07-28, and answers the client's version when it is one of those. |
| Registration path | Unknown. Both dynamic registration and a Client ID Metadata Document work. |
| Redirect URI | Unknown. HTTPS, loopback HTTP and an app scheme such as `cursor://` are accepted; `javascript:`, `data:` and fragments are not. |
| `resource` | Optional. If sent, it must be `SITE_URL` or `SITE_URL/mcp`. The token is bound to `/mcp` either way. |
| Scopes from the 401 header | The challenge advertises `read write destructive`. The consent screen starts at Read and change unless the client asked only for `read`. |
| Image and resource handling | Unknown. Every plot result leads with text and `structuredContent`, then the PNG and a link, so a client that drops images still has the numbers and the URL. |
| Elicitation | Unknown. Form confirmation is added only on a 2026-07-28 request whose `_meta` asks for elicitation. Every other revision gets the preview and `confirm_token` in the result. |
| Annotations and approval | Unknown. All four annotations are set on every tool. Destructive work is a separate tool and still needs a confirm token. |
| SSE on `POST` | The server never sends `text/event-stream`. `GET` and `DELETE` are 405. |
| Tool count and result size | 15 tools (12 on `/mcp/demo`). Text is capped at 8,000 characters and `structuredContent` at 200 KB. |

## ChatGPT (unverified until a live run)

| Point | This build |
|---|---|
| Protocol revision sent | Unknown. Same five revisions as above. |
| Elicitation without a session | The server keeps no session. A 2026-07-28 call can ask for a form in that response; there is nothing to resume later. |
| Tool-count limit | Unknown. 15 tools are listed. |
| Result-size limit | Unknown. The caps above apply before the result is returned. |

## What a later run should record

Date, client and the version it shows, the protocol version from `MCP_TRACE`, whether registration or a metadata document was used, the redirect URI, the scopes asked for, whether `resource` was sent, and whether the image and the annotations reached the model. `scripts/mcp-probe.mjs` reads `mcp_trace` lines and lists which of those fields are present. Screenshots belong in `shots07/` and are not in this change.

# OpenCode Zen routes, as observed

Field notes for pointing the advisor at [OpenCode Zen](https://opencode.ai/zen). Nothing
here is authoritative: the provider changes models and prices without notice, and the
observations below are stamped with the date they were made. Verify against
`GET https://opencode.ai/zen/v1/models` before you rely on any of it.

Verified 2026-11 / 2026-12.

## Two route shapes, on purpose

Zen speaks more than one protocol, and a DSH route may declare only **one** `api` for all
its models. So a profile usually needs two routes:

```yaml
llm-pi-ai:
  config:
    providers:
      # Mixed family served by the installed catalogue: Claude, Gemini 3.8, Grok, Qwen…
      opencode:
        apiKeyEnv: OPENCODE_API_KEY
        models: [...]

      # Models that only answer on the OpenAI-compatible endpoint.
      opencode-gemini4:
        displayName: OpenCode Zen · Gemini 4
        api: openai-completions
        baseURL: https://opencode.ai/zen/v1
        apiKeyEnv: OPENCODE_API_KEY
        models:
          - id: gemini-4-argon
            name: Gemini 4 Argon
            contextWindow: 1048576
            maxTokens: 65536
            input: [text, image]
            reasoningEfforts: { low: low, medium: medium, high: high }
          - id: gemini-4-carbon
            name: Gemini 4 Carbon
            # …same shape
```

Two rules that are easy to trip over:

- a route without an installed catalogue **must** declare both `api` and `baseURL`, and
  list every model it offers — there is no discovery at runtime;
- the route-level `api` applies to every model on that route, so a model that speaks a
  different protocol needs its own route. `provider` in the advisor config is that route
  name, which is why one dropdown can mix `opencode` and `opencode-gemini4` entries.

For OpenAI-compatible models the route `baseURL` is `https://opencode.ai/zen/v1` — note it
already ends in `/v1`, and the request path is appended to it.

## Endpoints

| family | endpoint | credential header |
| --- | --- | --- |
| Anthropic messages (Claude) | `https://opencode.ai/zen/v1/messages` | `x-api-key` + `anthropic-version` |
| OpenAI-compatible | `https://opencode.ai/zen/v1/chat/completions` | `Authorization: Bearer` |
| Google generative AI | `https://opencode.ai/inference/google/v1beta/models/<id>` | `x-goog-api-key` |

`/zen/v1beta/models/<id>:generateContent` is **not** the Google path — it answers 405. The
`inference/google/...` prefix is, and the SDK appends `:generateContent` itself.

## Model access is an account property

`GET /zen/v1/models` lists only what your account may use, so an absent model is not
necessarily a wiring bug. Two failure shapes seen while probing:

```
403 {"type":"permission_error","message":"Model access is disabled"}
403 {"type":"api_error","message":"Upstream request failed: Endpoint is unavailable."}
```

The first means the key lacks the model; the second was returned for a model that was
listed but not yet serving on that endpoint. Either way, the fix is on the account side —
the plugin has nothing to configure.

## Claude 5.5 rejects `thinking: {type: "disabled"}`

pi-ai disables thinking for reasoning-capable models by sending:

```json
{ "thinking": { "type": "disabled" } }
```

The Claude 5.5 family rejects that value and the call fails as
`advisor call failed (INVALID_REQUEST)` with:

```
400 invalid_request_error: To turn thinking off on this model, send
"thinking": {"type": "between_tools"} instead of {"type": "disabled"}.
```

Observed behaviour per model (max_tokens 256, direct HTTP):

| model | `disabled` | `between_tools` | `adaptive` | omit |
| --- | --- | --- | --- | --- |
| claude-sonnet-5-5 | 400 | 200 | 200 | 200 |
| claude-opus-5-5 | 400 | 400 | 200 | 200 |
| claude-haiku-5-5 | 200 | 400 | 200 | 200 |

No single thinking value satisfies all three, which is why the workable configuration is to
declare the offending models as non-reasoning for DSH:

```yaml
- id: claude-sonnet-5-5
  reasoningEfforts: false
```

`reasoningEfforts: false` makes pi-ai omit the thinking block entirely, which every model
accepts. The cost is that DSH can no longer ask those models for extended thinking — they
answer as plain chat models. As a bonus, the setting is picked up by the **next request**:
LLM profiles are re-read per operation, so this change needs no restart.

## Prices are per token and dated

At the time of writing, Zen listed Gemini 3.8 Flash at a promotional half price through
2026-12-31 and the Gemini 4 pair likewise, with multipliers that restore list price after
that. The advisor is cheap because it receives only the material you inline — but a huge
inline budget on an expensive model is still a huge request. Check
`cost.text.input.price`, `cost.cache.read` and `cost.text.output.price` in the catalogue
response, and remember that cached reads are billed too.

## Reference probe

A single call, with the credential from the profile's environment:

```bash
curl -s https://opencode.ai/zen/v1/messages \
  -H "x-api-key: $OPENCODE_API_KEY" \
  -H "anthropic-version: 2023-06-01" \
  -H 'content-type: application/json' \
  -d '{"model":"claude-sonnet-5-5","max_tokens":32,
       "messages":[{"role":"user","content":[{"type":"text","text":"Reply with exactly: READY"}]}]}'
```

A 200 with `READY` proves the key, the model, and the endpoint at once. The advisor performs
this same call, minus the tools.

# dsh-opencode-advisor

**Give a strong paid model a consulting seat — and take away its hands.**

A [DSH](https://github.com/deepseek-ai) (DeepSeek Harness) plugin that lets your agent
ask a paid model for advice, without ever handing that model your repository.

> **New here?** [docs/USAGE.zh-CN.md](docs/USAGE.zh-CN.md) is a step-by-step walkthrough:
> wiring up the OpenCode Zen routes, installing the plugin, when to flip the switch, and
> what a consult actually costs (Chinese).

The advisor is a **bare LLM request**: no tools, no shell, no filesystem, no sandbox.
It reads only the material the calling agent inlines and answers with text. The agent
that owns the tools performs every edit, every command, every verification. That split
is enforced by the wiring, not by the model's good behaviour.

```
agent (has every tool)  ──ask_advisor(question, context?, files?)──▶  advisor (has none)
        ◀──────────────────── analysis + recommended steps ────────┘
        └── does the actual work
```

## Why not just give the model a subagent?

Because a subagent inherits the parent's preset and therefore its write tools — "read
only" would rest on prompt compliance. Plan mode has the same problem: it gates *when*
tools run, not *whether* they exist.

A tool-less request is the only construction where "cannot change anything" is a
property of the architecture rather than of the model's mood. See
[docs/DESIGN.md](docs/DESIGN.md) for the full argument.

## Features

- **One tool** — `ask_advisor(question, context?, files?, model?)`.
- **Nothing to call** — the advisor gets no tool schema, so it cannot try.
- **Composer switch** — a small control above the chat input decides whether the agent
  may consult on its own. Off (default) means "only when I ask".
- **Prompt wiring** — while the switch is on, the host injects a system-prompt section
  naming the selected model; while it is off, the section disappears entirely.
- **No imports** — `index.js` imports only Node built-ins, so it loads from a `link:`
  dependency (see [the zero-import rule](docs/DESIGN.md#the-zero-import-rule)).
- **Tests that need no harness** — `npm test` drives `apply()` against a fake ctx.

## Requirements

- DSH with the `webServer` and `systemPrompt` services (any recent desktop build).
- A configured LLM route for the advisor, e.g. an OpenCode Zen route. See
  [docs/ZEN-ROUTES.md](docs/ZEN-ROUTES.md) for the quirks of that provider.
- Node 20+ (only for running the tests).

## Install

The plugin is a profile bundle. Three pieces make it load:

1. **A dependency** in your profile's `package.json`:

   ```json
   {
     "dependencies": {
       "dsh-opencode-advisor": "link:C:/path/to/dsh-opencode-advisor"
     }
   }
   ```

2. **A junction** at `node_modules/dsh-opencode-advisor` pointing at that directory
   (on Windows: `New-Item -ItemType Junction -Path ... -Target ...`).

3. **A bundle entry** in the same `package.json`:

   ```json
   {
     "dsh": {
       "profile": {
         "bundles": ["@deepseek-ai/dsh-base", "dsh-opencode-advisor"]
       }
     }
   }
   ```

Restart DSH. The tool appears as `ask_advisor`, and the composer gains the switch.

> The bundle's [`cordis.patch.yml`](cordis.patch.yml) mounts one plugin instance. Edit
> its `config` to choose which models the dropdown offers.

## Configure

```yaml
- insert:
    - id: opencode-advisor
      name: dsh-opencode-advisor
      config:
        models:
          - provider: opencode
            model: gemini-3.8-flash
            label: Gemini 3.8 Flash
          - provider: opencode
            model: claude-sonnet-5-5
            label: Claude Sonnet 5.5
        timeoutMs: 180000
```

`provider` is the **route** name declared in your `llm-pi-ai` config, not the model
family — two models can live on different routes and still share one advisor dropdown.
The first entry is the default when the caller names no model.

| key | default | meaning |
| --- | --- | --- |
| `toolName` | `ask_advisor` | name of the registered tool |
| `models` | one `gemini-3.8-flash` entry | advisor candidates; more than one adds a `model` parameter |
| `reasoningEffort` | unset | forwarded to the route when set |
| `maxTokens` | unset | output cap for the advisor |
| `timeoutMs` | `180000` | hard deadline; the stream is aborted on expiry |
| `maxFiles` | `8` | files the advisor may be handed per call |
| `maxFileChars` | `60000` | per-file truncation |
| `maxInlineChars` | `160000` | total inline budget across files |

## The tool

```
ask_advisor(question, context?, files?, model?)
```

| argument | meaning |
| --- | --- |
| `question` | what you are about to do and what you are unsure about (required) |
| `context` | verbatim material: a diff, a stack trace, logs, prior findings |
| `files` | paths (absolute, or relative to the session cwd) whose text is inlined; missing or non-regular paths are noted in the payload instead of failing |
| `model` | only present when several advisor models are configured |

Returns `{ model, answer, files?, elapsedMs }`, rendered as `[<provider>/<model>] <answer>`.

Errors are explicit and greppable: `advisor timed out after <ms>ms`,
`advisor call failed (<CODE>): <message>`, `advisor returned no text.`

## The composer switch

The switch carries the user's authorisation, so the agent does not have to guess:

- **off** — the tool exists, but the agent calls it only when the user asks in so many
  words ("ask the advisor", "get a second opinion"). The prompt section is empty and
  therefore dropped by the assembler.
- **on** — the host injects a section naming the selected model and telling the agent to
  consult once before a non-trivial change, then carry out every edit itself.

State lives in `~/.dsh/.dsh-advisor-toggle.json` (override with
`DSH_ADVISOR_STATE_FILE`) and is served over the loopback web server at
`GET|POST /dsh-advisor/state.json`. State is global, not per session.

## Troubleshooting

| symptom | cause |
| --- | --- |
| switch appears, `GET /dsh-advisor/state.json` → 404, `ask_advisor` missing | the host half failed to mount; check the host stderr for `cannot get property "..." without inject` or `ERR_MODULE_NOT_FOUND` |
| `advisor call failed (INVALID_REQUEST)` on Claude 5.5 | the route sends `thinking: {type: "disabled"}`, which that family rejects; declare those models `reasoningEfforts: false` |
| switch renders but saving fails (HTTP 500) | the host process cannot write `~/.dsh`; set `DSH_ADVISOR_STATE_FILE` somewhere writable |
| `advisor returned no text` | the model spent its whole budget on reasoning; raise `maxTokens` or lower `reasoningEffort` |

More: [docs/DESIGN.md](docs/DESIGN.md) (why the module imports nothing, why `inject`
names four services) and [docs/ZEN-ROUTES.md](docs/ZEN-ROUTES.md) (OpenCode Zen routes).

## Cost

Each call is **one** request to the configured model, billed by the provider. The advisor
never receives the conversation transcript — you pay for the material you choose to
inline, not for your history. A typical consult is a few thousand input tokens.

## License

[MIT](LICENSE).

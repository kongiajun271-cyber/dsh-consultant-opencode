# Design notes

Why the plugin is built the way it is. Everything here was learned the hard way, and
most of it is load-bearing.

## Why a bare LLM call

Three constructions were on the table:

| approach | where it fails |
| --- | --- |
| **plan mode** | it gates *when* tools run, not whether they exist; its own README says it does not restrict the agent |
| **subagent with a pinned model** | the child inherits the parent's preset, so it carries every write tool; "read only" rests on prompt compliance |
| **a tool-less request** | nothing to call — the model cannot act, whatever it decides |

Only the third makes read-onlyness structural. The advisor cannot "accidentally" run a
command, because no command was ever described to it.

The cost of that choice is explicit: the advisor knows only what the caller inlines. It
cannot go read a file, so the caller must hand it the excerpt. That is the entire point —
and it is also why the plugin stays cheap: no transcript, no exploration, one request.

## The zero-import rule

`index.js` imports nothing but `node:fs`, `node:os`, `node:path`. Not one
`@deepseek-ai/*` specifier. This is deliberate.

A profile plugin installed as a `link:` dependency is resolved through a junction, so
Node loads the module from its **real path**, outside the profile's `node_modules`. DSH's
install-scope resolver maps `@deepseek-ai/*` for importers *inside* the profile tree, so a
linked plugin that writes

```js
import Schema from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
```

fails at mount time with

```
<id> (dsh-opencode-advisor): failed to import: Error [ERR_MODULE_NOT_FOUND]:
Cannot find package '@deepseek-ai/schemastery' imported from <real path>/index.js
```

and the failure is silent from the UI's point of view: no tool is registered. (The desktop
app keeps the host subprocess's stderr in memory for crash reports only, so you will not
find it in a log file.)

Consequences that shape the code:

- the tool definition is written as **plain JSON Schema** and handed to
  `ctx.tools.register` directly — `register()` validates `output.render` and the output
  schema but does **not** convert `parameters`;
- config is normalized by hand (`normalizeConfig`) instead of a schemastery `Config`
  export, so bad values throw a `TypeError` naming the offending key;
- `test.mjs` needs no stubs at all: it fakes the two services and calls `apply()`.

The same rule is why the package ships no runtime dependency of any kind.

## Why `inject` names four services

```js
export const inject = ['tools', 'llm', 'systemPrompt', 'webServer']
```

Cordis reads service properties through a guarded accessor: touching `ctx.webServer`
without declaring it throws at the property access itself —

```
Error: cannot get property "webServer" without inject
```

— before any `typeof` guard can run. A lazy fallback therefore does not degrade
gracefully:

```js
const webServer = ctx.get?.('webServer') ?? ctx.webServer   // throws here
```

`apply()` aborts at that line, `ctx.tools.register` is never reached, and the tool
silently disappears. The confusing part: the client half still renders, because
`client.js` is loaded by the browser independently of the host entry point. So the
symptom looks like a broken switch, when the host plugin never mounted.

Declaring all four is also what makes the plugin wait: `apply` runs only once the services
exist, so `wirePrompt` and `registerRoutes` can use them directly.

## The switch protocol

```
~/.dsh/.dsh-advisor-toggle.json     ← single source of truth (host process writes it)
GET  /dsh-advisor/state.json        ← { enabled, model, updatedAt, models[] }
POST /dsh-advisor/state.json        ← { enabled?, model? } → same shape
```

- The route is served on the DSH loopback web server and rejects non-loopback peers,
  unknown models, non-boolean `enabled`, malformed JSON, and bodies over 4 KB.
- The switch is rendered by `client.js` as a `conversation.composer.dock` slot, which is
  why the package declares `dsh.client` in its `package.json`.
- The host turns the state into a system-prompt **variable** plus a **section** whose text
  is `{{opencode_advisor_toggle}}`. Variable names must match `/^[a-z][a-z0-9_]*$/`, and
  sections whose rendered text is empty are dropped by the assembler — so "off" costs zero
  prompt tokens rather than an "off" line in every request.
- Because the prompt section is re-read on each assembly, flipping the switch affects the
  very next turn without a restart.

## Prompt text is the fallback, not the mechanism

When the switch is on, the injected section tells the agent to consult before a
non-trivial change. That text matters for behaviour, but it is not what makes the advisor
safe. Safety comes from the request having no tools.

Corollary: never "fix" a wrong advisor answer by widening its access. If it needs more
material, the caller inlines more material.

## Testing approach

`test.mjs` builds a fake ctx:

- `tools.register` captures the definition and returns a disposer;
- `llm.stream` replays a scripted chunk list, can delay between chunks, and can hold the
  stream open until `request.signal` aborts (that is how the timeout path is exercised);
- `systemPrompt` records variables and sections;
- `webServer` records routes, and a small `EventEmitter`-based fake req/res drives the
  HTTP handler.

Nine groups cover defaults, the multi-model schema, the happy path, file inlining
(including missing/failed paths), provider errors, timeouts, argument validation, config
validation, and the composer switch end to end. Run with `npm test`.

## What this plugin deliberately does not do

- It does not retry, cache, or queue advisor calls — one call, one request.
- It does not persist advice or thread it back into the conversation.
- It does not decide *when* to consult beyond the switch; that judgement stays with the
  agent and the user.
- It does not grant the advisor any capability, ever. There is no flag for it.

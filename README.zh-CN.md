# dsh-opencode-advisor

给付费模型一个「顾问席位」，同时拿走它的手。

这是一个 [DSH](https://github.com/deepseek-ai)（DeepSeek Harness）插件：让你的 agent
向付费模型请教，但绝不把仓库交给它。

> **第一次用？** 先看 [docs/USAGE.zh-CN.md](docs/USAGE.zh-CN.md)：先把 OpenCode Zen 路由配通、
> 再装插件、开关怎么用、一次咨询到底花多少钱，一步一步来。

顾问是一次**裸 LLM 请求**——没有工具、没有 shell、没有文件系统、没有沙箱。它只能读到
调用方内联进去的材料，只能用文字回答。所有改动、命令、验证都由持有工具的 agent 自己完成。
这个分工由接线方式保证，而不是靠模型的自觉。

```
agent（拥有全部工具）──ask_advisor(question, context?, files?)──▶  顾问（什么工具都没有）
        ◀──────────────── 分析 + 建议的下一步 ────────────────────┘
        └── 自己动手
```

## 为什么不用子 agent？

因为子 agent 会继承父级的 preset，也就继承了写工具——「只读」只能靠提示词约束。
plan mode 同理：它限制的是**何时**用工具，而不是工具**存不存在**。

把工具从请求里彻底去掉，是唯一能让「改不了」成为架构属性、而不是模型心情的构造方式。
完整论证见 [docs/DESIGN.md](docs/DESIGN.md)。

## 特性

- **一个工具** —— `ask_advisor(question, context?, files?, model?)`。
- **它没有可调用的东西** —— 顾问拿不到任何工具 schema，连尝试的机会都没有。
- **输入框开关** —— 聊天输入框上方一个小控件，决定 agent 能否自己发起咨询。
  默认关（只有你明确要求时才问）。
- **提示词接线** —— 开关打开时，宿主向系统提示注入一段指令并指明所选模型；
  关闭时该段为空，渲染时自然消失。
- **零 import** —— `index.js` 只用 Node 内置模块，所以能从 `link:` 依赖加载
  （见 [零 import 规则](docs/DESIGN.md#the-zero-import-rule)）。
- **测试不需要宿主** —— `npm test` 用假 ctx 直接驱动 `apply()`。

## 环境要求

- 带有 `webServer` 与 `systemPrompt` 服务的 DSH（近期桌面版均可）。
- 一条已配置好的 LLM 路由（例如 OpenCode Zen 路由）。该提供方的坑见
  [docs/ZEN-ROUTES.md](docs/ZEN-ROUTES.md)。
- Node 20+（仅跑测试需要）。

## 安装

本插件以 profile bundle 的形式加载，需要三处配置：

1. **依赖**，写在 profile 的 `package.json`：

   ```json
   {
     "dependencies": {
       "dsh-opencode-advisor": "link:C:/path/to/dsh-opencode-advisor"
     }
   }
   ```

2. **junction**，在 `node_modules/dsh-opencode-advisor` 指向该目录
   （Windows：`New-Item -ItemType Junction -Path ... -Target ...`）。

3. **bundle 条目**，同一个 `package.json`：

   ```json
   {
     "dsh": {
       "profile": {
         "bundles": ["@deepseek-ai/dsh-base", "dsh-opencode-advisor"]
       }
     }
   }
   ```

重启 DSH。工具会以 `ask_advisor` 出现，输入框多出顾问开关。

> bundle 里的 [`cordis.patch.yml`](cordis.patch.yml) 挂载一个插件实例，
> 改它的 `config` 即可决定下拉里有哪些模型。

## 配置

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

`provider` 是你在 `llm-pi-ai` 里声明的**路由名**，不是模型家族——两个模型可以挂在不同
路由上，却共用同一个顾问下拉。第一项是调用方不指定模型时的默认值。

| 键 | 默认 | 含义 |
| --- | --- | --- |
| `toolName` | `ask_advisor` | 注册的工具名 |
| `models` | 一个 `gemini-3.8-flash` | 顾问候选；多于一个时工具多出 `model` 参数 |
| `reasoningEffort` | 未设 | 设置后透传给路由 |
| `maxTokens` | 未设 | 顾问输出上限 |
| `timeoutMs` | `180000` | 硬超时，到时中断流 |
| `maxFiles` | `8` | 每次最多内联几个文件 |
| `maxFileChars` | `60000` | 单文件截断 |
| `maxInlineChars` | `160000` | 所有文件合计内联预算 |

## 工具

```
ask_advisor(question, context?, files?, model?)
```

- `question` —— 你打算做什么、哪里不确定（必填）。
- `context` —— 原文材料：diff、堆栈、日志、先前结论。
- `files` —— 路径（绝对，或相对会话工作目录）；文件缺失或不是普通文件时会写进载荷而不是报错。
- `model` —— 仅在配置了多个顾问模型时出现。

返回 `{ model, answer, files?, elapsedMs }`，渲染成 `[<provider>/<model>] <answer>`。

错误信息明确、可搜索：`advisor timed out after <ms>ms`、
`advisor call failed (<CODE>): <message>`、`advisor returned no text.`

## 输入框开关

开关承载的是用户的授权，所以 agent 不需要猜：

- **关** —— 工具存在，但只在用户明说（「问顾问」「让顾问看看」「找个第二意见」）时才调用。
  此时提示词段落为空，会被组装器丢弃。
- **开** —— 宿主注入一段指令，指明所选模型，并让 agent 在做非平凡改动前咨询一次，
  然后自己执行所有编辑。

状态存在 `~/.dsh/.dsh-advisor-toggle.json`（可用 `DSH_ADVISOR_STATE_FILE` 覆盖），
通过回环 web 路由 `GET|POST /dsh-advisor/state.json` 读写。状态是全局的，不按会话。

## 排错

| 现象 | 原因 |
| --- | --- |
| 开关出现、`GET /dsh-advisor/state.json` 返回 404、`ask_advisor` 不在工具表 | 宿主半边挂载失败；去看宿主 stderr 里的 `cannot get property "..." without inject` 或 `ERR_MODULE_NOT_FOUND` |
| Claude 5.5 报 `advisor call failed (INVALID_REQUEST)` | 路由发了 `thinking: {type: "disabled"}`，该系列拒绝；给这些模型设 `reasoningEfforts: false` |
| 开关能显示但保存失败（HTTP 500） | 宿主进程写不了 `~/.dsh`；把 `DSH_ADVISOR_STATE_FILE` 指到可写位置 |
| `advisor returned no text` | 模型把预算全花在思考上；提高 `maxTokens` 或降低 `reasoningEffort` |

更多：[docs/DESIGN.md](docs/DESIGN.md)（为什么零 import、为什么 `inject` 要写四个服务）、
[docs/ZEN-ROUTES.md](docs/ZEN-ROUTES.md)（OpenCode Zen 路由的坑）。

## 成本

每次咨询是**一次**请求，由提供方计费。顾问不会拿到对话历史——你只为主动内联的材料付费，
不为整段 transcript 付费。一次典型咨询是几千个 input token。

## 许可证

[MIT](LICENSE)。

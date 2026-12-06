# 使用指南

这份文档只讲一件事：**怎么把它装起来、怎么在日常里用它**。
原理和取舍见 [DESIGN.md](DESIGN.md)，OpenCode Zen 的接口细节见 [ZEN-ROUTES.md](ZEN-ROUTES.md)。

---

## 它解决什么问题

你手上有一个很强的模型（比如 Claude 5.5、Gemini 4），但它贵；你日常干活的是便宜模型（比如 DeepSeek Flash）。
于是矛盾是：想让强模型把关，又不敢让它动手 —— 它一动，就是几十万 token 的上下文、几美元的账单。

这个插件把强模型放进一个**只有嘴、没有手**的位置：

- 它看不到你的会话历史；
- 它没有文件系统、没有 shell、没有任何工具；
- 它只能读你**主动贴给它**的那段材料，然后给出结论和建议；
- 所有改动仍然由持有工具的 agent 执行。

一句话：**顾问只出主意，动手的还是你自己。**

---

## 一、先决条件

| 需要 | 说明 |
| --- | --- |
| DSH 桌面版 | 需要有 `webServer` 与 `systemPrompt` 两个服务（近几个版本都有） |
| 一条能用的 LLM 路由 | 顾问要调用的模型，得先在 `llm-pi-ai` 里配好 |
| Node 20+ | 只有跑测试时需要 |

先确认路由是通的。在 DSH 里随便新建会话、选一次目标模型、问一句“你好”，能正常回复就说明路由没问题。

---

## 二、安装（三步）

> 下面以 `C:\plugins\dsh-opencode-advisor` 作为插件目录示例，换成你自己的路径即可。
> **这个目录装好之后不要移动或改名**，否则 junction 会断。

### 第 1 步：放到一个固定位置

把仓库整个目录拷到 `C:\plugins\dsh-opencode-advisor`。目录里应该有 `index.js`、`client.js`、`cordis.patch.yml`、`package.json`。

### 第 2 步：改 profile 的 `package.json`

文件位置：`C:\Users\<你的用户名>\.dsh\profiles\desktop\package.json`

加两处（注意是**同一个文件的两处**）：

```json
{
  "dependencies": {
    "dsh-opencode-advisor": "link:C:/plugins/dsh-opencode-advisor"
  },
  "dsh": {
    "profile": {
      "bundles": [
        "@deepseek-ai/dsh-base",
        "...",
        "dsh-opencode-advisor"
      ]
    }
  }
}
```

要点：

- `dependencies` 里用 `link:` + **正斜杠**路径；
- `bundles` 里加的是**包名** `dsh-opencode-advisor`，不是目录名；
- 这个文件**不能带 BOM**。用记事本另存为 UTF-8（无 BOM），或者直接用 DSH 写文件的方式改。

### 第 3 步：建 junction

在 profile 的 `node_modules` 里建一个指向插件目录的链接（名字必须是 `dsh-opencode-advisor`）：

```powershell
New-Item -ItemType Junction `
  -Path   "C:\Users\<你的用户名>\.dsh\profiles\desktop\node_modules\dsh-opencode-advisor" `
  -Target "C:\plugins\dsh-opencode-advisor"
```

然后**重启 DSH**。

### 怎么确认装好了

重启后看两个地方：

1. 输入框上方（模型选择器那一带）多出一个**顾问开关**和模型下拉；
2. 让 agent 调一次工具，比如直接说「用 ask_advisor 问一下：现在这个目录里有什么」。

如果开关出现了但开关点不动、且 `ask_advisor` 不在工具表里 —— 说明宿主半边没挂上，去看 [排错](#六排错) 的第一行。

---

## 三、配置顾问用哪个模型

改插件目录里的 `cordis.patch.yml`：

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
          - provider: opencode-gemini4
            model: gemini-4-argon
            label: Gemini 4 Argon
        timeoutMs: 180000
```

三个容易踩的点：

- **`provider` 是路由名**，不是模型厂商。模型挂在哪个路由上就写哪个名字，两个不同路由的模型可以共用一个下拉。
- **第一项是默认值**：agent 不指定 `model` 时用它。
- 改完 `cordis.patch.yml` **需要重启 DSH**（这个文件是启动时读的）；而开关状态、模型选择是热生效的，不用重启。

想控制花销，就只留一两个模型；模型越多，agent 越可能挑贵的那个。

---

## 四、日常怎么用

### 开关关着（默认）

agent 只有在你**明说**的时候才会咨询。有效的说法：

- 「问顾问：这个改法有没有隐患」
- 「让顾问看看这段代码」
- 「找个第二意见」
- 「先问一下顾问再动手」

没这么说的时候，它自己干活，不会偷偷花钱。

### 开关打开

等于你**预先授权**：agent 在做非平凡改动前会先咨询一次，拿到意见后自己执行。
适合这些场景：

- 重构、改公共接口、动配置和依赖
- 线上问题定位（让它先给几个假设，再决定怎么验）
- 一时看不懂的报错

注意：开关是**全局**的，不是按会话；关掉它就是一个动作。

### 三种好用的问法

**1. 让它评审方案（最常见的用处）**

> 我准备把会话缓存从 JSON 文件换成 SQLite。问顾问：这个迁移在并发写和崩溃恢复上有什么风险？

**2. 让它做假设排查**

> 报错是 `ERR_MODULE_NOT_FOUND: Cannot find package '@deepseek-ai/schemastery'`，用 `link:` 装的插件。问顾问：有哪几种可能，按可能性排序。

**3. 让它审一段 diff**

> 把这段 diff 给顾问看，问它有没有漏掉的边界情况。
> （然后让 agent 用 `files` 参数把 diff 文件内联进去）

### 它做不到什么（别指望）

- 不能读仓库里别的文件 —— 你没内联的内容它一概不知道；
- 不能跑命令、不能验证自己的建议；
- 不会记住上一次咨询（每次都是独立请求）。

所以正确的用法是：**你负责提供材料，它负责判断，agent 负责执行和验证。**

---

## 五、成本

顾问便宜的原因很朴素：它只收到你内联的那点材料，而不是整段对话历史。

按 OpenCode Zen 的公开价（2026-12 抓取，Gemini 3.8 Flash 有折扣）：

| 一次咨询的规模 | 输入 | 输出 | 约合 |
| --- | --- | --- | --- |
| 轻量（问一句 + 小上下文） | ~2k | ~500 | $0.007 |
| 常规（带一段 diff / 日志） | ~6.5k | ~800 | $0.016 |
| 重度（贴了很长的文件） | ~20k | ~1.5k | $0.041 |

对比一下：把整段 20 万 token 的历史发给同一个模型，**单次**就是 $0.30 上下 —— 一次顶二十次咨询。

两个会悄悄抬高成本的坏习惯：

- **问得太勤**：每一步都问一句，173 次就是 $2.8（还是比全程用贵模型省，但没必要）；
- **材料给太多**：把整个文件贴进去而不是相关那 40 行。

`maxFileChars`（默认 60000）和 `maxInlineChars`（默认 160000）就是给这两件事兜底的，按需调小。

---

## 六、排错

| 现象 | 原因与处理 |
| --- | --- |
| 开关出现了，但点不动、`ask_advisor` 也不在工具表 | 宿主半边没挂上。常见两个原因：<br>① 插件里 import 了 `@deepseek-ai/*`，而 `link:` 让它从真实路径加载 → `ERR_MODULE_NOT_FOUND`；<br>② `export const inject` 少写了某个服务 → `cannot get property "X" without inject`。<br>两者都会让 `apply` 中途失败，工具静默消失。 |
| 开关能点，但提示“状态保存失败”（HTTP 500） | DSH 进程写不了 `~/.dsh`。设环境变量 `DSH_ADVISOR_STATE_FILE` 指到可写位置。 |
| Claude 5.5 报 `advisor call failed (INVALID_REQUEST)` | 路由发了 `thinking: {type: "disabled"}`，5.5 系列不接受。在该模型的配置里加 `reasoningEfforts: false`。 |
| `advisor returned no text` | 推理把预算用完了。提高 `maxTokens` 或降低 `reasoningEffort`。 |
| 顾问回答得很敷衍 / 答非所问 | 大概率是材料给少了。把相关的那段代码、完整报错、判定标准一起内联进去。 |

`GET /dsh-advisor/state.json` 返回 404，是判断“宿主没挂上”最快的信号：

```powershell
(Invoke-WebRequest -UseBasicParsing "http://127.0.0.1:<DSH端口>/dsh-advisor/state.json").Content
```

返回 JSON 说明宿主活着（问题在别处）；返回 404 说明宿主插件压根没加载。

---

## 七、卸载

1. 从 profile `package.json` 的 `bundles` 里删掉 `dsh-opencode-advisor`，再删 `dependencies` 里的那行；
2. 删掉 `node_modules\dsh-opencode-advisor` 这个 junction；
3. 重启 DSH。

状态文件 `~/.dsh/.dsh-advisor-toggle.json` 可以留也可以删，不会影响别的东西。

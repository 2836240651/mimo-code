# MiniCode WebUI PRD 实施包

## 目标

MiniCode WebUI 要严格沿用 Claude Code 的核心工作方式：用户输入进入同一条 agent loop，模型可以思考、调用工具、接收工具结果、继续推进任务，并把权限审批、记忆加载、能力刷新、会话恢复和上下文压缩都纳入可观察的工程闭环。

第一阶段目标不是做营销式界面，而是交付一个可长期工作的本地工程控制台：

- 前端展示会话、工具调用、工具结果、progress、权限审批、记忆和 MCP 状态。
- 后端复用现有 `runAgentTurn`、工具注册、权限管理、session、memory、context collapse。
- Electron 启动时自动拉起同一套 Web 服务，exe 使用构建后的静态资源。
- 每一段开发后运行类型检查、测试，并用浏览器自动化验证真实 WebUI。

## 用户场景

1. 用户打开 exe 或运行 WebUI，看到当前工作目录、模型、权限边界、skills、MCP 和 memory。
2. 用户输入一个工程任务，WebUI 立即显示 user 消息，agent 通过 Claude Code 风格循环执行。
3. 模型调用工具时，界面出现 running 状态；工具结束后显示 success/error、输出摘要和完整内容。
4. 遇到写文件、命令或路径权限时，界面弹出审批，不绕过执行路径。
5. 用户可随时刷新能力，重新读取模型配置、skills、MCP 和 memory。
6. 用户可查看工具清单、记忆报告、会话历史，并 fork/重命名/删除会话。

## Claude Code 对齐原则

- Loop-first：WebUI 只做可视化和输入层，不实现另一套 agent。
- Tool protocol-first：所有工具调用通过 `ToolRegistry`，本地工具和 MCP 工具统一展示。
- Permission-in-path：权限请求来自 `PermissionManager`，前端只负责响应审批。
- Memory-on-refresh：刷新能力必须重新读取配置、skills、MCP 和 instruction files。
- Transcript as events：用户消息、assistant、progress、tool start/result、context 和 error 分离展示。
- Review before broad changes：阶段性开发后进行本地代码审查、类型检查和测试。

## 第一阶段范围

### 后端

- 保留 `/api/status`，补充可直接渲染的工具、skills、MCP、memory、runtime 信息。
- `/api/status` 支持按会话返回 context tokens、窗口大小、利用率和 accounting source。
- 保留 `/api/tools`，用于工具抽屉和能力自检。
- 工具清单必须暴露 input schema，让用户能审查模型可用工具的参数形状。
- 保留 `/api/refresh`，刷新 runtime、skills、MCP、system prompt 和 memory 报告。
- 新增项目记忆写入能力，把用户保存的长期工程偏好追加到 `.mini-code/MINI.md`，并刷新 system prompt。
- 刷新能力或写入记忆后，活跃会话的 system prompt 必须立即同步，并通过短 digest 暴露可验证状态，但不暴露完整 system prompt。
- 新增会话删除能力，清理内存中的活跃会话和磁盘上的 session 文件。
- 会话列表和状态接口必须暴露后端权威 busy 状态，避免刷新或多窗口场景误判 agent 是否仍在运行。
- 权限审批请求必须能从 `/api/status?sessionId=...` 恢复，刷新页面或重选会话后仍可继续响应审批。
- SSE 事件继续承载 agent loop 的用户、assistant、progress、工具、权限和上下文事件。
- 修复 slash command 的 busy 结束事件一致性，避免界面卡在运行中。

### 前端

- 三栏工作台：会话列表、transcript 主区、状态检查器。
- 顶部提供工具、记忆、压缩、刷新、重命名、Fork、删除等 Claude Code 常用控制。
- 删除会话必须经过浏览器确认，避免误清理长期工作记录。
- 运行中的会话在列表和状态面板中明确标记，并禁止重复提交、删除等冲突操作。
- 正在等待审批的会话在列表中明确标记，审批弹窗可由 SSE 事件或状态刷新恢复。
- 工具面板支持展开查看每个工具的输入 schema。
- 状态检查器展示模型来源、工具数量、MCP 连接、skills、memory 和权限摘要。
- 状态检查器展示当前会话的 system prompt digest，作为刷新和记忆加载已经生效的非敏感证据。
- 上下文面板展示当前会话的 token 利用率、窗口大小和 provider usage / estimate 来源。
- 记忆面板支持保存项目级记忆，保存后立即刷新 memory 报告。
- 工具调用块采用稳定布局，running/success/error 有明确视觉状态。
- 刷新后立即更新 inspector，不需要重载页面。

### Electron / exe

- 开发模式加载 Vite 页面，生产模式加载内置 Web 静态目录。
- exe 启动自动创建本地 Web server，并在窗口关闭前释放 server 和 MCP 资源。

## 非目标

- 不重写核心 agent loop。
- 不引入新的后端框架。
- 不新增远程账号体系。
- 不在第一阶段实现完整 IDE bridge、LSP、sub-agent swarm。

## 验收清单

- `npm run check` 通过。
- `npm test` 通过，或明确记录失败原因。
- `npm run web:build` 通过。
- 本地 WebUI 可打开，`/api/status` 和 `/api/tools` 可返回 JSON。
- 会话可通过 WebUI 和 `/api/sessions/:id` 删除，删除后列表不再显示该会话。
- `/api/sessions` 和 `/api/status?sessionId=...` 能显示运行中的会话状态，重复提交返回 409。
- 权限请求挂起时，刷新状态接口能返回 `pendingPermission`，前端能恢复审批弹窗并提交决策。
- 写入项目记忆后，当前会话的 `systemPromptDigest` 会变化，证明后续 agent turn 已使用刷新后的 system prompt。
- Browser 自动化能在页面输入任务，并观察到 assistant/progress/tool 相关输出。
- 修改过的中文 Markdown 文件读回后中文正常显示。

## 迭代节奏

1. 写 PRD 实施包。
2. 小步实现后端/前端改动。
3. 运行 check/test/build。
4. 自审关键改动，重点看 agent loop 状态、权限、会话保存和 UI 卡死风险。
5. 启动 WebUI，用 Browser 验证一次模型/工具闭环。

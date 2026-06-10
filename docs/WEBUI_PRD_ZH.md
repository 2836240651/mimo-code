# MiniCode Claude Code WebUI + Electron PRD 实施包

## 目标

在现有 MiniCode TypeScript CLI 基础上，新增一个严格复用 Claude Code 风格 runtime 的 WebUI 和 Electron 桌面壳。WebUI 只作为同一套 Agent 执行闭环的可视化入口，不重写模型调用、工具执行、权限审批、记忆加载、MCP 挂载、上下文压缩或会话持久化。

## 核心原则

- Agent 执行仍走 `runAgentTurn`、`ToolRegistry`、`PermissionManager`、`session`、`memory` 和 compact 工具链。
- CLI/TUI 与 Web 后端共享同一个 runtime factory，避免行为分叉。
- WebUI 展示结构化状态：用户输入、进度、工具调用、工具结果、最终回答、上下文压缩和权限审批。
- Electron 首版作为本地桌面壳，负责启动本地 Web 服务并打开应用窗口。
- 首版不做多用户、远程访问、云同步、复杂 IDE bridge 或密钥配置 UI。

## 功能范围

### 共享 Agent Runtime

- 抽取 CLI 初始化逻辑，统一创建 runtime、工具注册表、MCP hydration、权限管理器、模型适配器、system prompt、content replacement state 和 context collapse state。
- 提供刷新 system prompt 的能力，刷新时重新读取 skills、MCP 状态、权限摘要和 memory 文件。
- 保留 mock 模型模式，便于无真实模型时做前端和 API 回归。

### Web 后端

- 使用 Node 原生 `http` 实现本地服务，不引入 Express。
- 提供 JSON API：
  - `GET /api/status`
  - `GET /api/tools`
  - `GET /api/sessions`
  - `POST /api/sessions`
  - `GET /api/sessions/:id/transcript`
  - `POST /api/sessions/:id/messages`
  - `GET /api/sessions/:id/events`
  - `POST /api/sessions/:id/fork`
  - `POST /api/sessions/:id/rename`
  - `POST /api/permissions/:requestId`
  - `POST /api/refresh`
- 使用 SSE 推送 agent 运行事件，前端不轮询工具状态。
- 权限审批请求在后端挂起，前端确认后回到同一轮 agent。

### WebUI

- 使用 React + Vite + TypeScript。
- 布局采用工作台结构：左侧会话列表，中间 transcript 和输入区，右侧状态、工具、记忆、MCP 面板。
- transcript 清晰区分 user、assistant、progress、tool、context 和 pending 状态。
- 输入区支持普通消息和核心斜杠命令入口。
- 权限审批以侧栏/弹层呈现，展示风险、命令、路径、diff 或说明。
- 刷新后可从后端恢复当前会话 transcript。

### Electron 桌面壳

- Electron main 进程启动本地 Web 后端。
- 开发模式加载 Vite dev server，生产模式加载打包后的静态资源服务。
- 提供 `electron:dev` 和 `electron:build` 脚本。
- 首版优先生成 Windows portable exe。

## 验收标准

- CLI/TUI 原有命令和测试不回退。
- WebUI 能创建/恢复会话，发送输入并显示 progress、tool、final。
- 工具调用和权限审批仍由现有工具层和权限层执行。
- `/tools`、记忆刷新、会话 fork/rename 可用。
- Electron dev 模式能打开桌面窗口并连通后端。
- `npm run check`、`npm run lint`、`npm test` 通过。
- Browser 验证能打开 WebUI，并完成一次只读 agent 能力测试。

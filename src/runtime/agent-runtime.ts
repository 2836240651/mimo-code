import { AnthropicModelAdapter } from '../anthropic-adapter.js'
import { loadRuntimeConfig, type RuntimeConfig } from '../config.js'
import { MockModelAdapter } from '../mock-model.js'
import {
  PermissionManager,
  type PermissionPromptHandler,
} from '../permissions.js'
import { buildSystemPrompt } from '../prompt.js'
import { discoverSkills } from '../skills.js'
import { createDefaultToolRegistry, hydrateMcpTools } from '../tools/index.js'
import type { ToolRegistry } from '../tool.js'
import type { ChatMessage, ModelAdapter } from '../types.js'
import {
  createContextCollapseState,
  type ContextCollapseState,
} from '../compact/context-collapse.js'
import {
  createContentReplacementState,
  type ContentReplacementState,
} from '../utils/tool-result-storage.js'

export type AgentRuntime = {
  cwd: string
  runtime: RuntimeConfig | null
  tools: ToolRegistry
  model: ModelAdapter
  permissions: PermissionManager
  messages: ChatMessage[]
  contentReplacementState: ContentReplacementState
  contextCollapseState: ContextCollapseState
  refreshSystemPrompt: () => Promise<void>
  refreshCapabilities: () => Promise<void>
  dispose: () => Promise<void>
}

export async function createAgentRuntime(args: {
  cwd: string
  permissionPrompt?: PermissionPromptHandler
}): Promise<AgentRuntime> {
  let runtime: RuntimeConfig | null = null
  try {
    runtime = await loadRuntimeConfig()
  } catch {
    runtime = null
  }

  const tools = await createDefaultToolRegistry({
    cwd: args.cwd,
    runtime,
  })
  const mcpHydration = hydrateMcpTools({
    cwd: args.cwd,
    runtime,
    tools,
  }).catch(() => {
    // Startup should remain usable even if one MCP server fails.
  })
  const permissions = new PermissionManager(args.cwd, args.permissionPrompt)
  await permissions.whenReady()

  const model =
    process.env.MINI_CODE_MODEL_MODE === 'mock'
      ? new MockModelAdapter()
      : new AnthropicModelAdapter(tools, loadRuntimeConfig)

  const messages: ChatMessage[] = [
    {
      role: 'system',
      content: await buildSystemPrompt(args.cwd, permissions.getSummary(), {
        skills: tools.getSkills(),
        mcpServers: tools.getMcpServers(),
      }),
    },
  ]

  const runtimeState: AgentRuntime = {
    cwd: args.cwd,
    runtime,
    tools,
    model,
    permissions,
    messages,
    contentReplacementState: createContentReplacementState(),
    contextCollapseState: createContextCollapseState(),
    refreshSystemPrompt: async () => {
      messages[0] = {
        role: 'system',
        content: await buildSystemPrompt(args.cwd, permissions.getSummary(), {
          skills: tools.getSkills(),
          mcpServers: tools.getMcpServers(),
        }),
      }
    },
    refreshCapabilities: async () => {
      try {
        runtime = await loadRuntimeConfig()
      } catch {
        runtime = null
      }
      runtimeState.runtime = runtime
      tools.setSkills(await discoverSkills(args.cwd))
      await hydrateMcpTools({
        cwd: args.cwd,
        runtime,
        tools,
      }).catch(() => {
        // A refresh should not break the active session if an MCP server fails.
      })
      await runtimeState.refreshSystemPrompt()
    },
    dispose: async () => {
      await mcpHydration
      await tools.dispose()
    },
  }

  await runtimeState.refreshSystemPrompt()

  return runtimeState
}

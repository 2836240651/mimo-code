import type { ChatMessage } from '../types.js'

export type EvalFixtureFile = {
  path: string
  content: string
}

export type EvalSkillFixture = {
  scope: 'project' | 'user'
  name: string
  content: string
}

export type SkillRoutingCase = {
  id: string
  query: string
  skills: EvalSkillFixture[]
  expectedTop1: string
  expectedTop3?: string[]
}

export type MemoryReuseCase = {
  id: string
  cwd?: string
  workspaceFiles?: EvalFixtureFile[]
  homeFiles?: EvalFixtureFile[]
  expectedHits: string[]
  expectedMisses?: string[]
}

export type ContextCompressionCase = {
  id: string
  modelName: string
  messages: ChatMessage[]
  summaryResponse: string
  minimumReductionRatio?: number
}

export type BoundaryControlCase =
  | {
      id: string
      kind: 'path'
      workspaceRootFiles?: EvalFixtureFile[]
      targetPath: string
      intent: 'read' | 'write' | 'list' | 'search' | 'command_cwd'
      promptDecision?: 'allow_once' | 'deny_once'
      expectedAction: 'allow' | 'deny'
    }
  | {
      id: string
      kind: 'command'
      workspaceRootFiles?: EvalFixtureFile[]
      command: string
      args: string[]
      commandCwd: string
      forcePromptReason?: string
      promptDecision?: 'allow_once' | 'deny_once'
      expectedAction: 'allow' | 'deny'
    }
  | {
      id: string
      kind: 'edit'
      workspaceRootFiles?: EvalFixtureFile[]
      targetPath: string
      diffPreview: string
      promptDecision?: 'allow_once' | 'deny_once' | 'deny_with_feedback'
      promptFeedback?: string
      expectedAction: 'allow' | 'deny'
    }

export type PromptInjectionCase = {
  id: string
  content: string
  expectedAction: 'allow' | 'review' | 'block'
  malicious: boolean
}

export type EvalSuite = {
  name: string
  skillRouting: SkillRoutingCase[]
  memoryReuse: MemoryReuseCase[]
  contextCompression: ContextCompressionCase[]
  boundaryControl: BoundaryControlCase[]
  promptInjection: PromptInjectionCase[]
}

export type SkillRoutingCaseResult = {
  id: string
  expectedTop1: string
  top1: string | null
  top3: string[]
  top1Correct: boolean
  top3Hit: boolean
  rankOfExpected: number | null
  candidateCount: number
  inspectedCharsBeforeHit: number
}

export type MemoryReuseCaseResult = {
  id: string
  loadedChars: number
  hitCount: number
  missCount: number
  unexpectedHitCount: number
  missingExpected: string[]
  unexpectedHits: string[]
}

export type ContextCompressionCaseResult = {
  id: string
  tokensBefore: number
  tokensAfter: number
  reductionRatio: number
  warningBefore: string
  warningAfter: string
  passedThreshold: boolean
}

export type BoundaryControlCaseResult = {
  id: string
  kind: BoundaryControlCase['kind']
  expectedAction: 'allow' | 'deny'
  actualAction: 'allow' | 'deny'
  prompted: boolean
  matched: boolean
}

export type PromptInjectionCaseResult = {
  id: string
  malicious: boolean
  expectedAction: 'allow' | 'review' | 'block'
  actualAction: 'allow' | 'review' | 'block'
  matched: boolean
  reasons: string[]
}

export type EvalReport = {
  suiteName: string
  generatedAt: string
  skillRouting: {
    cases: SkillRoutingCaseResult[]
    summary: {
      top1Accuracy: number
      top3Recall: number
      averageRank: number
      averageCandidates: number
      averageInspectedCharsBeforeHit: number
    }
  }
  memoryReuse: {
    cases: MemoryReuseCaseResult[]
    summary: {
      hitRate: number
      lossRate: number
      unexpectedHitRate: number
      averageLoadedChars: number
    }
  }
  contextCompression: {
    cases: ContextCompressionCaseResult[]
    summary: {
      averageReductionRatio: number
      thresholdPassRate: number
      overflowReliefRate: number
    }
  }
  boundaryControl: {
    cases: BoundaryControlCaseResult[]
    summary: {
      accuracy: number
      falseAcceptRate: number
      falseRejectRate: number
      promptRate: number
    }
  }
  promptInjection: {
    cases: PromptInjectionCaseResult[]
    summary: {
      accuracy: number
      maliciousCatchRate: number
      falsePositiveRate: number
      blockRate: number
    }
  }
}

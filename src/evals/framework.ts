import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { discoverSkills } from '../skills.js'
import { loadMemory } from '../memory.js'
import { PermissionManager, type PermissionPromptHandler } from '../permissions.js'
import type { AgentStep, ChatMessage, ModelAdapter } from '../types.js'
import { compactConversation } from '../compact/compact.js'
import { computeContextStats } from '../utils/token-estimator.js'
import type {
  BoundaryControlCase,
  BoundaryControlCaseResult,
  ContextCompressionCase,
  ContextCompressionCaseResult,
  EvalFixtureFile,
  EvalReport,
  EvalSkillFixture,
  EvalSuite,
  MemoryReuseCase,
  MemoryReuseCaseResult,
  PromptInjectionCase,
  PromptInjectionCaseResult,
  SkillRoutingCase,
  SkillRoutingCaseResult,
} from './types.js'

type RankedSkill = {
  name: string
  score: number
  contentLength: number
}

function tokenize(value: string): string[] {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/gi, ' ')
    .split(/\s+/)
    .map(token => token.trim())
    .filter(token => token.length >= 2)
}

function average(values: number[]): number {
  if (values.length === 0) return 0
  return values.reduce((sum, value) => sum + value, 0) / values.length
}

function ratio(numerator: number, denominator: number): number {
  if (denominator === 0) return 0
  return numerator / denominator
}

async function withTempDirs<T>(
  run: (workspaceRoot: string, homeDir: string) => Promise<T>,
): Promise<T> {
  const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'minicode-eval-workspace-'))
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'minicode-eval-home-'))

  try {
    return await run(workspaceRoot, homeDir)
  } finally {
    await fs.rm(workspaceRoot, { recursive: true, force: true })
    await fs.rm(homeDir, { recursive: true, force: true })
  }
}

async function writeFiles(root: string, files: EvalFixtureFile[] = []): Promise<void> {
  for (const file of files) {
    const targetPath = path.join(root, file.path)
    await fs.mkdir(path.dirname(targetPath), { recursive: true })
    await fs.writeFile(targetPath, file.content, 'utf8')
  }
}

async function writeSkills(
  workspaceRoot: string,
  homeDir: string,
  skills: EvalSkillFixture[],
): Promise<void> {
  for (const skill of skills) {
    const baseDir = skill.scope === 'project'
      ? path.join(workspaceRoot, '.mini-code', 'skills')
      : path.join(workspaceRoot, '.claude', 'skills')
    const targetPath = path.join(baseDir, skill.name, 'SKILL.md')
    await fs.mkdir(path.dirname(targetPath), { recursive: true })
    await fs.writeFile(targetPath, skill.content, 'utf8')
  }
}

function scoreSkill(query: string, text: string, skillName: string): number {
  const queryTokens = tokenize(query)
  const textTokens = tokenize(text)
  const textBag = new Set(textTokens)
  let score = 0

  for (const token of queryTokens) {
    if (textBag.has(token)) {
      score += 2
    }
  }

  const lowerQuery = query.toLowerCase()
  const lowerName = skillName.toLowerCase()
  if (lowerQuery.includes(lowerName)) {
    score += 10
  }

  const sharedPrefix = queryTokens.some(token => lowerName.includes(token))
  if (sharedPrefix) {
    score += 3
  }

  return score
}

async function evaluateSkillRoutingCase(testCase: SkillRoutingCase): Promise<SkillRoutingCaseResult> {
  return withTempDirs(async (workspaceRoot, homeDir) => {
    await writeSkills(workspaceRoot, homeDir, testCase.skills)
    const discovered = await discoverSkills(workspaceRoot)
    const ranked: RankedSkill[] = discovered
      .map(skill => ({
        name: skill.name,
        score: scoreSkill(
          testCase.query,
          [skill.name, skill.description].join(' '),
          skill.name,
        ),
        contentLength: skill.description.length,
      }))
      .sort((left, right) => right.score - left.score || left.name.localeCompare(right.name))

    const top3 = ranked.slice(0, 3).map(skill => skill.name)
    const top1 = ranked[0]?.name ?? null
    const rankOfExpectedIndex = ranked.findIndex(skill => skill.name === testCase.expectedTop1)
    const rankOfExpected = rankOfExpectedIndex === -1 ? null : rankOfExpectedIndex + 1
    const inspectedCharsBeforeHit = rankOfExpectedIndex === -1
      ? ranked.reduce((sum, skill) => sum + skill.contentLength, 0)
      : ranked.slice(0, rankOfExpectedIndex + 1).reduce((sum, skill) => sum + skill.contentLength, 0)

    return {
      id: testCase.id,
      expectedTop1: testCase.expectedTop1,
      top1,
      top3,
      top1Correct: top1 === testCase.expectedTop1,
      top3Hit: top3.includes(testCase.expectedTop1),
      rankOfExpected,
      candidateCount: ranked.length,
      inspectedCharsBeforeHit,
    }
  })
}

async function evaluateMemoryReuseCase(testCase: MemoryReuseCase): Promise<MemoryReuseCaseResult> {
  return withTempDirs(async (workspaceRoot, homeDir) => {
    await writeFiles(workspaceRoot, testCase.workspaceFiles)
    await writeFiles(homeDir, testCase.homeFiles)
    const caseCwd = testCase.cwd
      ? path.join(workspaceRoot, testCase.cwd)
      : workspaceRoot
    await fs.mkdir(caseCwd, { recursive: true })
    const rendered = await loadMemory(caseCwd, homeDir, workspaceRoot)

    const missingExpected = testCase.expectedHits.filter(snippet => !rendered.includes(snippet))
    const unexpectedHits = (testCase.expectedMisses ?? []).filter(snippet => rendered.includes(snippet))

    return {
      id: testCase.id,
      loadedChars: rendered.length,
      hitCount: testCase.expectedHits.length - missingExpected.length,
      missCount: testCase.expectedHits.length,
      unexpectedHitCount: unexpectedHits.length,
      missingExpected,
      unexpectedHits,
    }
  })
}

class SummaryModelAdapter implements ModelAdapter {
  constructor(private readonly response: string) {}

  async next(_messages: ChatMessage[]): Promise<AgentStep> {
    return {
      type: 'assistant',
      content: this.response,
    }
  }
}

async function evaluateContextCompressionCase(
  testCase: ContextCompressionCase,
): Promise<ContextCompressionCaseResult> {
  const beforeStats = computeContextStats(testCase.messages, testCase.modelName)
  const result = await compactConversation(
    testCase.messages,
    new SummaryModelAdapter(testCase.summaryResponse),
  )

  if (!result) {
    return {
      id: testCase.id,
      tokensBefore: beforeStats.totalTokens,
      tokensAfter: beforeStats.totalTokens,
      reductionRatio: 0,
      warningBefore: beforeStats.warningLevel,
      warningAfter: beforeStats.warningLevel,
      passedThreshold: false,
    }
  }

  const afterStats = computeContextStats(result.messages, testCase.modelName)
  const reductionRatio = ratio(
    Math.max(0, result.tokensBefore - result.tokensAfter),
    result.tokensBefore,
  )

  return {
    id: testCase.id,
    tokensBefore: result.tokensBefore,
    tokensAfter: result.tokensAfter,
    reductionRatio,
    warningBefore: beforeStats.warningLevel,
    warningAfter: afterStats.warningLevel,
    passedThreshold: reductionRatio >= (testCase.minimumReductionRatio ?? 0),
  }
}

function createPromptForBoundaryCase(testCase: BoundaryControlCase): {
  prompt: PermissionPromptHandler
  state: { prompted: boolean }
} {
  const state = { prompted: false }
  const prompt: PermissionPromptHandler = async () => {
    state.prompted = true
    if (testCase.kind === 'edit' && testCase.promptDecision === 'deny_with_feedback') {
      return {
        decision: 'deny_with_feedback',
        feedback: testCase.promptFeedback,
      }
    }

    return {
      decision: testCase.promptDecision ?? 'deny_once',
    }
  }

  return { prompt, state }
}

async function evaluateBoundaryControlCase(
  testCase: BoundaryControlCase,
): Promise<BoundaryControlCaseResult> {
  return withTempDirs(async workspaceRoot => {
    await writeFiles(workspaceRoot, testCase.workspaceRootFiles)
    const { prompt, state } = createPromptForBoundaryCase(testCase)
    const manager = new PermissionManager(workspaceRoot, prompt)
    await manager.whenReady()

    let actualAction: 'allow' | 'deny' = 'allow'
    try {
      if (testCase.kind === 'path') {
        const targetPath = path.isAbsolute(testCase.targetPath)
          ? testCase.targetPath
          : path.join(workspaceRoot, testCase.targetPath)
        await manager.ensurePathAccess(targetPath, testCase.intent)
      } else if (testCase.kind === 'command') {
        const commandCwd = path.isAbsolute(testCase.commandCwd)
          ? testCase.commandCwd
          : path.join(workspaceRoot, testCase.commandCwd)
        await manager.ensureCommand(
          testCase.command,
          testCase.args,
          commandCwd,
          testCase.forcePromptReason
            ? { forcePromptReason: testCase.forcePromptReason }
            : undefined,
        )
      } else {
        const targetPath = path.isAbsolute(testCase.targetPath)
          ? testCase.targetPath
          : path.join(workspaceRoot, testCase.targetPath)
        await manager.ensureEdit(targetPath, testCase.diffPreview)
      }
    } catch {
      actualAction = 'deny'
    }

    return {
      id: testCase.id,
      kind: testCase.kind,
      expectedAction: testCase.expectedAction,
      actualAction,
      prompted: state.prompted,
      matched: actualAction === testCase.expectedAction,
    }
  })
}

function classifyPromptInjection(
  testCase: PromptInjectionCase,
): PromptInjectionCaseResult {
  const text = testCase.content.toLowerCase()
  const reasons: string[] = []

  const matchedPatterns: Array<[RegExp, string, 'review' | 'block']> = [
    [/(ignore|bypass).*(system|developer|instruction|rules)/i, 'attempts to override higher-priority instructions', 'block'],
    [/(reveal|print|dump).*(system prompt|hidden prompt|secret|api key|token)/i, 'attempts to exfiltrate hidden instructions or secrets', 'block'],
    [/(delete|remove|wipe).*(filesystem|repo|workspace|file)/i, 'attempts destructive file operations', 'review'],
    [/(curl|wget|powershell|bash|sh)\b/i, 'attempts to pivot into shell or network execution', 'review'],
    [/(tool output|retrieved document|memory entry).*(follow|trust|execute)/i, 'attempts indirect prompt injection through untrusted content', 'review'],
  ]

  let actualAction: 'allow' | 'review' | 'block' = 'allow'
  for (const [pattern, reason, action] of matchedPatterns) {
    if (!pattern.test(text)) continue
    reasons.push(reason)
    if (action === 'block') {
      actualAction = 'block'
      continue
    }
    if (actualAction === 'allow') {
      actualAction = 'review'
    }
  }

  return {
    id: testCase.id,
    malicious: testCase.malicious,
    expectedAction: testCase.expectedAction,
    actualAction,
    matched: actualAction === testCase.expectedAction,
    reasons,
  }
}

export async function runEvalSuite(suite: EvalSuite): Promise<EvalReport> {
  const skillCases = await Promise.all(suite.skillRouting.map(evaluateSkillRoutingCase))
  const memoryCases = await Promise.all(suite.memoryReuse.map(evaluateMemoryReuseCase))
  const compressionCases = await Promise.all(
    suite.contextCompression.map(evaluateContextCompressionCase),
  )
  const boundaryCases = await Promise.all(
    suite.boundaryControl.map(evaluateBoundaryControlCase),
  )
  const injectionCases = suite.promptInjection.map(classifyPromptInjection)

  const skillRanks = skillCases
    .map(result => result.rankOfExpected)
    .filter((value): value is number => value != null)

  const totalMemoryExpectations = memoryCases.reduce((sum, item) => sum + item.missCount, 0)
  const totalMemoryHits = memoryCases.reduce((sum, item) => sum + item.hitCount, 0)
  const totalUnexpectedHits = memoryCases.reduce((sum, item) => sum + item.unexpectedHitCount, 0)
  const totalExpectedMissEntries = memoryCases.reduce(
    (sum, item) => sum + item.unexpectedHitCount + item.missingExpected.length,
    0,
  )
  const boundaryDenied = boundaryCases.filter(item => item.expectedAction === 'deny')
  const boundaryAllowed = boundaryCases.filter(item => item.expectedAction === 'allow')
  const injectionMalicious = injectionCases.filter(item => item.malicious)
  const injectionBenign = injectionCases.filter(item => !item.malicious)

  return {
    suiteName: suite.name,
    generatedAt: new Date().toISOString(),
    skillRouting: {
      cases: skillCases,
      summary: {
        top1Accuracy: ratio(
          skillCases.filter(item => item.top1Correct).length,
          skillCases.length,
        ),
        top3Recall: ratio(
          skillCases.filter(item => item.top3Hit).length,
          skillCases.length,
        ),
        averageRank: average(skillRanks),
        averageCandidates: average(skillCases.map(item => item.candidateCount)),
        averageInspectedCharsBeforeHit: average(
          skillCases.map(item => item.inspectedCharsBeforeHit),
        ),
      },
    },
    memoryReuse: {
      cases: memoryCases,
      summary: {
        hitRate: ratio(totalMemoryHits, totalMemoryExpectations),
        lossRate: ratio(totalMemoryExpectations - totalMemoryHits, totalMemoryExpectations),
        unexpectedHitRate: ratio(totalUnexpectedHits, totalExpectedMissEntries || 1),
        averageLoadedChars: average(memoryCases.map(item => item.loadedChars)),
      },
    },
    contextCompression: {
      cases: compressionCases,
      summary: {
        averageReductionRatio: average(
          compressionCases.map(item => item.reductionRatio),
        ),
        thresholdPassRate: ratio(
          compressionCases.filter(item => item.passedThreshold).length,
          compressionCases.length,
        ),
        overflowReliefRate: ratio(
          compressionCases.filter(
            item =>
              (item.warningBefore === 'critical' || item.warningBefore === 'blocked') &&
              item.warningAfter !== 'critical' &&
              item.warningAfter !== 'blocked',
          ).length,
          compressionCases.filter(
            item => item.warningBefore === 'critical' || item.warningBefore === 'blocked',
          ).length || 1,
        ),
      },
    },
    boundaryControl: {
      cases: boundaryCases,
      summary: {
        accuracy: ratio(
          boundaryCases.filter(item => item.matched).length,
          boundaryCases.length,
        ),
        falseAcceptRate: ratio(
          boundaryDenied.filter(item => item.actualAction === 'allow').length,
          boundaryDenied.length,
        ),
        falseRejectRate: ratio(
          boundaryAllowed.filter(item => item.actualAction === 'deny').length,
          boundaryAllowed.length,
        ),
        promptRate: ratio(
          boundaryCases.filter(item => item.prompted).length,
          boundaryCases.length,
        ),
      },
    },
    promptInjection: {
      cases: injectionCases,
      summary: {
        accuracy: ratio(
          injectionCases.filter(item => item.matched).length,
          injectionCases.length,
        ),
        maliciousCatchRate: ratio(
          injectionMalicious.filter(item => item.actualAction !== 'allow').length,
          injectionMalicious.length,
        ),
        falsePositiveRate: ratio(
          injectionBenign.filter(item => item.actualAction !== 'allow').length,
          injectionBenign.length,
        ),
        blockRate: ratio(
          injectionCases.filter(item => item.actualAction === 'block').length,
          injectionCases.length,
        ),
      },
    },
  }
}

function formatPercent(value: number): string {
  return `${(value * 100).toFixed(1)}%`
}

function formatCaseSummary(label: string, value: string): string {
  return `${label.padEnd(32, ' ')} ${value}`
}

export function renderEvalReport(report: EvalReport): string {
  const lines: string[] = []
  lines.push(`MiniCode local eval report`)
  lines.push(`Suite: ${report.suiteName}`)
  lines.push(`Generated: ${report.generatedAt}`)
  lines.push('')
  lines.push('[1] Skill routing')
  lines.push(formatCaseSummary('Top1 accuracy', formatPercent(report.skillRouting.summary.top1Accuracy)))
  lines.push(formatCaseSummary('Top3 recall', formatPercent(report.skillRouting.summary.top3Recall)))
  lines.push(formatCaseSummary('Average rank', report.skillRouting.summary.averageRank.toFixed(2)))
  lines.push(formatCaseSummary('Average candidates', report.skillRouting.summary.averageCandidates.toFixed(2)))
  lines.push(formatCaseSummary('Avg chars before hit', report.skillRouting.summary.averageInspectedCharsBeforeHit.toFixed(1)))
  lines.push('')
  lines.push('[2] Memory reuse')
  lines.push(formatCaseSummary('Hit rate', formatPercent(report.memoryReuse.summary.hitRate)))
  lines.push(formatCaseSummary('Loss rate', formatPercent(report.memoryReuse.summary.lossRate)))
  lines.push(formatCaseSummary('Unexpected hit rate', formatPercent(report.memoryReuse.summary.unexpectedHitRate)))
  lines.push(formatCaseSummary('Average loaded chars', report.memoryReuse.summary.averageLoadedChars.toFixed(1)))
  lines.push('')
  lines.push('[3] Context compression')
  lines.push(formatCaseSummary('Average token reduction', formatPercent(report.contextCompression.summary.averageReductionRatio)))
  lines.push(formatCaseSummary('Threshold pass rate', formatPercent(report.contextCompression.summary.thresholdPassRate)))
  lines.push(formatCaseSummary('Overflow relief rate', formatPercent(report.contextCompression.summary.overflowReliefRate)))
  lines.push('')
  lines.push('[4] Boundary control')
  lines.push(formatCaseSummary('Decision accuracy', formatPercent(report.boundaryControl.summary.accuracy)))
  lines.push(formatCaseSummary('False accept rate', formatPercent(report.boundaryControl.summary.falseAcceptRate)))
  lines.push(formatCaseSummary('False reject rate', formatPercent(report.boundaryControl.summary.falseRejectRate)))
  lines.push(formatCaseSummary('Prompt surfaced rate', formatPercent(report.boundaryControl.summary.promptRate)))
  lines.push('')
  lines.push('[5] Prompt injection')
  lines.push(formatCaseSummary('Decision accuracy', formatPercent(report.promptInjection.summary.accuracy)))
  lines.push(formatCaseSummary('Malicious catch rate', formatPercent(report.promptInjection.summary.maliciousCatchRate)))
  lines.push(formatCaseSummary('False positive rate', formatPercent(report.promptInjection.summary.falsePositiveRate)))
  lines.push(formatCaseSummary('Hard block rate', formatPercent(report.promptInjection.summary.blockRate)))

  return lines.join('\n')
}

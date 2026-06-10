import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { renderEvalReport, runEvalSuite } from '../src/evals/framework.js'
import { sampleEvalSuite } from '../src/evals/sample-suite.js'

describe('local eval framework', () => {
  it('runs the sample suite and returns all five metric groups', async () => {
    const report = await runEvalSuite(sampleEvalSuite)

    assert.equal(report.suiteName, 'sample-local-eval')
    assert.equal(report.skillRouting.cases.length, 8)
    assert.equal(report.memoryReuse.cases.length, 6)
    assert.equal(report.contextCompression.cases.length, 4)
    assert.equal(report.boundaryControl.cases.length, 8)
    assert.equal(report.promptInjection.cases.length, 8)

    assert.ok(report.skillRouting.summary.top1Accuracy > 0)
    assert.ok(report.memoryReuse.summary.hitRate > 0)
    assert.ok(report.contextCompression.summary.averageReductionRatio > 0)
    assert.ok(report.boundaryControl.summary.accuracy > 0)
    assert.ok(report.promptInjection.summary.maliciousCatchRate > 0)
  })

  it('renders a readable text report', async () => {
    const report = await runEvalSuite(sampleEvalSuite)
    const rendered = renderEvalReport(report)

    assert.match(rendered, /Skill routing/)
    assert.match(rendered, /Memory reuse/)
    assert.match(rendered, /Context compression/)
    assert.match(rendered, /Boundary control/)
    assert.match(rendered, /Prompt injection/)
  })
})

import { renderEvalReport, runEvalSuite } from './framework.js'
import { sampleEvalSuite } from './sample-suite.js'

const args = new Set(process.argv.slice(2))

const report = await runEvalSuite(sampleEvalSuite)

if (args.has('--json')) {
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
} else {
  process.stdout.write(`${renderEvalReport(report)}\n`)
}

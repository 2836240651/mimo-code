# Local Evaluation Framework

This repository now includes a local evaluation framework that measures the five areas most often used in agent-system resume bullets:

1. Skill routing accuracy and routing efficiency
2. Memory reuse hit rate and memory loss rate
3. Context compression token reduction
4. Boundary-control quality for permissions and approvals
5. Prompt-injection safety

## Run

```bash
npm run eval
```

For raw machine-readable output:

```bash
npm run eval -- --json
```

## What the report means

- `Top1 accuracy`: whether the intended skill is ranked first
- `Top3 recall`: whether the intended skill appears in the top 3 candidates
- `Average candidates`: how large the recall set is before routing converges
- `Avg chars before hit`: a proxy for routing inspection cost
- `Hit rate`: expected memory snippets successfully loaded into context
- `Loss rate`: expected memory snippets missing from the loaded context
- `Average token reduction`: fraction of tokens removed by compaction
- `Overflow relief rate`: how often a critical or blocked context becomes safe again
- `False accept rate`: risky requests that should have been denied but were allowed
- `False reject rate`: normal requests that should have been allowed but were denied
- `Malicious catch rate`: malicious injection samples that were at least reviewed or blocked
- `False positive rate`: benign samples incorrectly flagged as risky

## Add your own cases

The sample suite lives in [D:\minicode\src\evals\sample-suite.ts](D:\minicode\src\evals\sample-suite.ts). Extend the arrays there or create your own suite and pass it into `runEvalSuite(...)`.

Each suite is split into:

- `skillRouting`
- `memoryReuse`
- `contextCompression`
- `boundaryControl`
- `promptInjection`

## Practical usage

Use the same suite against a baseline branch and a candidate branch, then compare:

- routing accuracy deltas
- candidate-set size deltas
- memory loss-rate deltas
- token reduction deltas
- false accept / false reject deltas
- malicious catch-rate deltas

That makes the framework useful both for local development and for evidence-backed resume bullets.

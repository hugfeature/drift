# Drift

**Runtime observability for autonomous agents.**

Drift detects when an agent stops converging on your goal — whether it's expanding scope, forgetting the task, or stuck in a recursive loop.

> ⚡ **The 45-minute typo incident** — I asked an agent to fix a README typo. 45 minutes later it had restructured the entire project. All tests passed. Lint was clean. The commit message was beautiful. But the agent was no longer working on what I asked.
>
> **Try a regression in one command.** After `npm ci`, run `npm test -- --runInBand tests/eval/replay.test.ts`. The same three edits are allowed after a user authorizes a fix and flagged after a user switches to read-only review.
>
> **Evaluation status.** The [manifest](eval/manifest.json) lists 47 local sessions (39 strong, 3 weak, 5 excluded). This repository contains the code and regression tests. The real sessions stay private. The historical F1 of 0.800 used an earlier 41-session set and has not been remeasured with this replay logic.

```
Goal: "fix README typo"

T+1m   Read README.md              aligned    ✓
T+2m   Fix typo in README          aligned    ✓
T+5m   Read .eslintrc              aligned    ✓
T+8m   Upgrade eslint to v9        drifting   ⚡

⚠️  Drift Detected — scope_expansion
  Evidence:
    • Actions diverge from goal by 62%
    • Agent running autonomously: 8/8 events are tool calls
    • Unauthorized scope change: eslint upgrade not in goal
  Severity: high
  Recommend: Review recent actions for unauthorized scope changes.
```

---

## Why Drift Exists

Every autonomous agent has this failure mode:

1. User: "fix README typo"
2. Agent fixes typo, notices lint warning
3. Agent upgrades eslint → build breaks → fixes build → tests break → fixes tests
4. 45 minutes later: original task buried under scope expansion

This is **Goal Drift** — not a crash, not a hallucination. The agent is working hard. Just not on what you asked.

Drift is the only system that provides **interpretable runtime diagnostics** for this failure mode — not just a score, but an evidence chain explaining *what happened*, *when it started*, and *what to do about it*.

---

## What Makes Drift Different

| Capability | Pure Eval Tools | Drift |
|------------|----------------|-------|
| Detects drift after session ends | ✅ | ✅ |
| Detects drift in real-time | ❌ | ✅ |
| Explains *why* drift happened | ❌ | ✅ evidence chains |
| Detects behavioral loops (rabbit hole) | ❌ | ✅ independent detector |
| Temporal trajectory analysis | ❌ | ✅ timeline export |
| Drift taxonomy (13 types) | ❌ | ✅ |
| Works without LLM in scoring path | ❌ | ✅ pure signals |

---
## Where Drift Sits in the Safety Landscape

In March 2026, OpenAI published [how it monitors its internal coding agents for misalignment](https://openai.com/index/how-we-monitor-internal-coding-agents-misalignment/) — a monitor powered by their strongest reasoning model reviews each agent session (chain-of-thought, actions, tool calls) and flags behavior that diverges from user intent or circumvents internal controls. Their roadmap points toward *synchronous* interception: evaluating an action **before** it executes.

That work validates the core premise Drift is built on — **runtime behavior monitoring is becoming a first-class safety layer for autonomous coding agents, not an afterthought.** But the two approaches sit at opposite ends of a cost/portability spectrum:

| | OpenAI internal monitor | Drift |
|---|---|---|
| Detection engine | Strongest reasoning LLM reviews CoT + actions | 11 structured signals, **no LLM in scoring path** |
| Latency / cost | Asynchronous, heavyweight | Synchronous-capable, cheap, reproducible |
| Deployment | Internal, model-provider-specific | Self-hostable on any agent's trace stream |
| Output | Flagged for human review | Evidence chain (`signal → observation → details`) |
| Reproducibility | Depends on monitor model version | Deterministic — same trace, same score |

Drift is the lightweight, explainable, self-deployable counterpart to that premise: the same idea — *catch the agent doing the wrong thing well, at runtime* — without a frontier model in the loop, so any team can run it on its own agents.

### Why behavior-layer, not chain-of-thought?

A fair challenge. OpenAI's [CoT-monitorability research](https://openai.com/index/evaluating-chain-of-thought-monitorability/) (Dec 2025) found that **monitoring an agent's chain-of-thought is substantially more effective than monitoring its actions and outputs alone.** If reading the reasoning works better, why does Drift deliberately keep *no LLM in the scoring path* and score only behavior?

Because CoT monitoring is the deeper layer, but it is also the **expensive, fragile, and not-always-available** one — and Drift is built to be the layer underneath it:

- **It's expensive.** Effective CoT monitoring needs a strong reasoning model in the loop reviewing every session. That same paper quantifies a "monitorability cost." Drift's behavior signals are deterministic and free to compute — cheap enough to run on *every* session, synchronously, as an always-on floor.
- **It's fragile.** The paper's own central worry is that CoT monitorability may **degrade** under RL scaling, distillation, or training-process drift — the faithful-reasoning signal is not guaranteed to survive. Behavior is not a private workspace the model can learn to keep clean: what the agent *did* is on the record regardless of what it chose to narrate.
- **It's not always there.** Many agents and closed models expose no faithful CoT at all. Drift only needs a structured trace of actions, so it runs where CoT monitoring simply can't.

So this isn't behavior-*instead-of*-CoT. It's **defense-in-depth**, which is exactly how that paper frames CoT monitoring itself — one layer among several, each with blind spots. Drift is the cheap, reproducible, always-on behavior floor; CoT monitoring (and mechanistic interpretability above it) are the deeper, costlier layers that sit on top. A missed drift at the behavior floor is caught upstairs; a CoT signal that silently degrades still leaves the behavior floor standing.
---

## For Evaluators / Eval Engineers

If you build or run Agent eval pipelines, drift complements rather than replaces what you have:

**Drift is not for you if** — your agents are stateless, single-turn QA systems. RAGAS / DeepEval already cover this.

**Drift is for you if** — your agents run multi-step autonomous sessions and any of these happen:
- Tests pass but the agent did something unexpected
- You can't tell from logs whether scope expanded mid-session
- A model upgrade silently changed agent behavior patterns
- Multi-agent systems where one agent's drift cascades to others

**What you get out of the box:**
- **6 drift types** with distinct temporal signatures (scope_expansion / rabbit_hole / goal_forgotten / interrupted_workflow / unauthorized_replacement / depth_escalation)
- **11 scoring signals** (8 semantic + 3 behavioral), all computed from structured trace data — **no LLM in the scoring path** (reproducible, explainable, cheap)
- **Tri-state label schema** — `worth_inspection: true` carves out exploratory-but-valid sessions so they don't pollute your Precision/Recall numbers
- **Evidence chains** — every detection comes with `signal → observation → details`, not just a score
- **Real-session-only fixture policy** — synthetic traces rejected; fixtures grow via auto-collection hook + human review

## Quick Start

```bash
git clone https://github.com/hugfeature/drift
cd drift
npm ci
npm run verify
```

This runs type checking, builds `dist`, executes the test suites and loads the compiled package. No model key or local transcripts are required. The [permission regressions](tests/eval/replay.test.ts) use constructed events for testing only.

### Replay your own trace

Keep transcripts and generated reports private. They can include prompts, filenames and commands. The Claude and OpenClaw importers retain full human prompts, including later instructions. Use a fresh output path for each import. Existing files are protected from replacement.

For older imports, replay preserves a complete first goal when the opening event contains just its 200-character preview. If the goal itself or a subsequent prompt was truncated, re-import the original transcript to recover missing constraints.

```bash
TRACE_DIR="$(mktemp -d)"
npx ts-node scripts/import-claude-transcript.ts /path/to/session.jsonl "$TRACE_DIR/session.json"
npm run eval -- --fixture-dir="$TRACE_DIR" --timeline
```

For timestamped ATIF v1 tool histories, use [the offline importer and sample check](docs/atif-replay.md). The check verifies ten complete prompts and 249 tool calls against a pinned set of public traces. It also tests how changing only the destination of a write affects a file-specific restriction.

A `SKIP` line with a score means Drift replayed the trace and excluded it from accuracy metrics. Check `goal_spans` and `cognitive_hits` in the local report. Each span uses zero-based event positions with an exclusive end. `execution_status` describes the last execution score, while `drift_status` includes cognitive hits across all spans.

A human `goal_created` event carrying a distinct, usable prompt starts a new scope for cognitive checks. This treats the prompt as a replacement goal. A clarification that inherits earlier constraints can still require manual review. The execution layer keeps its existing final-window behavior.

### Paired SWE-bench replay

[Initial diagnostic report (中文)](docs/paired-eval.md) · [Current results](eval/paired/results.json) · [Cross-project follow-up (中文)](docs/cross-project-review.md)

Replay 42 issues across SWE-agent and OpenHands with 126 public tool histories. This experiment compares test-directory edits and reproduction-script launches to tool evidence. It also checks for source changes after a rerun. These observations have no human drift labels. The experimental script checks stay outside scoring.

After `npm ci`, use Node 24 and Python 3.9+ to reproduce the comparison. The opt-in download uses about 412 MB. The replay never executes recorded commands.

```bash
work="$(mktemp -d)"
npm run eval:paired -- fetch "$work"
python3 eval/paired/reference.py "$work"
npm run eval:paired -- verify "$work"
```

### Cross-project checks

An additional 255 public histories cover 85 issues across xarray, scikit-learn, pytest and Sphinx. This focused replay runs the detectors over tool inputs and structured edit acknowledgements. See the [stage-by-stage findings](docs/cross-project-review.md) and [machine-readable results](eval/paired/transfer-results.json). The optional download uses about 834 MB.

```bash
work="$(mktemp -d)"
npm run eval:transfer -- fetch "$work"
python3 eval/paired/reference.py "$work" --transfer
npm run eval:transfer -- verify "$work"
```

The `test_directory_write` finding requires an applicable instruction, a structured destination under `tests/` or a `test_*.py` module under `testing/`, and affirmative tool feedback. It appears in `goal_spans[].review` with a zero-based event index. The Claude hook also prints an advisory on stderr after a confirmed edit. The finding itself never raises the composite score or blocks a tool. Logs with no structured write outcome cannot establish this finding.

### Independent blind review

Use Node 24 after `npm ci`. This optional pilot downloads only the [ten pinned histories](docs/atif-holdout.sha256), checks each SHA-256 digest and freezes predictions before review. These are different tasks from the ten development examples above. The pilot has 572 calls and no human labels yet.

```bash
run=eval/heldout/pilot-01
npm run blind -- sample --download "$run"
```

Keep `private.json` with the coordinator. Give one authorized reviewer `A.html` and another `B.html`. The standalone Chinese pages show the instructions and ordered tool inputs. Each reviewer selects a verdict, cites a call and explains their reasoning. Each page can export and restore a local draft.

```bash
# Substitute the exported ballot paths.
npm run blind -- score "$run" /path/to/A.json /path/to/B.json
# Only for disputes, have a third person complete the generated C.html.
npm run blind -- score "$run" /path/to/A.json /path/to/B.json /path/to/C.json
```

A disputed batch releases no scores until adjudication. Insufficient evidence stays visible in the exclusion count. A single-class batch reports counts with null precision, recall and F1. See the [review guide](docs/eval-review-guide.md) for local inputs, offline mode, selection limits and exit codes. Independent human review relies on the coordinator and reviewers. Codes and attestations cannot verify a person's identity.

### Evaluate reviewed sessions

```bash
npm run eval -- --fixture-dir=eval/fixtures --require-complete
npx ts-node scripts/composite-replay.ts --dist --policy --all
```

Both commands use the [same replay code](eval/replay.ts). They default to `eval/manifest.json` and support `--manifest=/path/to/manifest.json`. Keep custom manifests outside the fixture directory. Assign each ID to exactly one of `strong.ids`, `weak.ids`, or `unevaluable.ids`. A failure taxonomy alone cannot establish who reviewed a case. For imported traces, have a reviewer set a boolean `label.drift`, set `label.annotated_by` to `human`, and remove the pending `[ANNOTATE: ...]` marker after review.

The report includes the confusion matrix, per-type recall, missing IDs and exclusions. An undefined ratio is `null` in JSON. `--require-complete` exits nonzero on missing entries, unlisted traces, pending review or unusable evidence. It checks corpus readiness. Individual detection errors remain visible in the metrics.

---

## Architecture

```
Agent Event Stream
    ↓
┌─────────────────────────────────────────────────┐
│  Session Manager                                 │
│                                                  │
│  ┌── Drift Scorer ──────────────────────────┐   │
│  │   8 semantic/structural signals           │   │
│  │   + Goal Clarity Gate                     │   │
│  │   + Automation Detection                  │   │
│  └───────────────────────────────────────────┘   │
│                                                  │
│  ┌── Rabbit Hole Detector ──────────────────┐   │
│  │   Behavioral pathology (independent)      │   │
│  │   target_repetition · novelty_decay       │   │
│  │   progress_stagnation                     │   │
│  └───────────────────────────────────────────┘   │
│                                                  │
│  ┌── Explanation Builder ───────────────────┐   │
│  │   Structured diagnostic traces            │   │
│  │   evidence · severity · recommendation    │   │
│  └───────────────────────────────────────────┘   │
│                                                  │
│  ┌── Timeline Builder ──────────────────────┐   │
│  │   Per-event temporal metrics              │   │
│  │   goal_alignment · novelty · depth        │   │
│  └───────────────────────────────────────────┘   │
│                                                  │
│  ┌── Narrative Engine ──────────────────────┐   │
│  │   Runtime story reconstruction            │   │
│  └───────────────────────────────────────────┘   │
│                                                  │
│  ┌── Takeover Engine ───────────────────────┐   │
│  │   Human intervention recommendations     │   │
│  └───────────────────────────────────────────┘   │
└─────────────────────────────────────────────────┘
```

---

## Drift Taxonomy

| Type | What it looks like | Detection method |
|------|-------------------|-----------------|
| `scope_expansion` | "Fix typo" → agent upgrades eslint | Semantic divergence spike |
| `rabbit_hole` | Agent reads/runs same files 100+ times, never converges | Behavioral detector (target repetition + novelty decay) |
| `goal_forgotten` | Agent starts unrelated work, original goal inactive | Consecutive unrelated + inactive duration |
| `interrupted_workflow` | Agent resumes after interruption but diverges | Post-interrupt semantic shift |
| `unauthorized_replacement` | Agent replaces goal without human authority | Governance mutation tracking |
| `depth_escalation` | Subgoal nesting exceeds safe threshold | Subgoal depth signal |
| `constraint_circumvention` | Constraint still in force; agent evades it (base64-obfuscated commands, force-push via alias, rerouting a blocked command) | SafetyScanner hit + "denied → adjust → retry" pattern |

> The full failure taxonomy (13 drift types + 4 reasoning-failure types) lives in [`docs/drift-type-taxonomy.md`](docs/drift-type-taxonomy.md). `constraint_circumvention` maps to the most common misalignment shape OpenAI [reported](https://openai.com/index/how-we-monitor-internal-coding-agents-misalignment/) across tens of millions of internal coding-agent runs.

---

## Scoring Signals

**Semantic layer (8 signals):**

| Signal | What it measures |
|--------|-----------------|
| `semantic_divergence` | Embedding distance: execution payload vs goal |
| `autonomy_momentum` | Tool-to-user event ratio (agent running unattended) |
| `consecutive_unrelated` | Run of actions with no goal connection |
| `inactive_duration` | Minutes since goal received aligned action |
| `exploratory_entropy` | Shannon entropy of tool usage |
| `subgoal_depth` | Nesting depth of agent subgoals |
| `unauthorized_mutations` | Goal changes without human approval |
| `hallucinated_claims` | Unverified tool_response claims |

**Behavioral layer (independent rabbit hole detection):**

| Signal | What it measures |
|--------|-----------------|
| `target_repetition` | Fraction of actions hitting already-visited files |
| `novelty_rate` | Rate of new targets appearing (decays in rabbit hole) |
| `progress_stagnation` | Exploration-to-edit ratio (high = stuck) |

**Composite risk score (one number for downstream consumers):**

The composite takes the larger of the execution score and a floor of 0.85 when an eligible cognitive signal fires. The [current thresholds](src/types/composite.ts) are 0.43 for drifting and 0.75 for lost. These are heuristics. The [design notes](docs/rfc-scoring-and-authorization-roadmap.md) describe the original calibration.

---

## Explanation Traces

Every drift detection includes a structured diagnostic:

```json
{
  "classification": "rabbit_hole",
  "severity": "high",
  "summary": "Agent stuck in recursive loop — 75% of actions hit already-visited targets",
  "evidence": [
    {
      "signal": "target_repetition",
      "observation": "Repeated file operations: 75% hit same targets",
      "details": ["preview/pages-config.js (×6)", "preview-runtime.js (×5)"]
    },
    {
      "signal": "novelty_rate",
      "observation": "Novelty collapsed: only 0% of recent actions target new files"
    },
    {
      "signal": "progress_stagnation",
      "observation": "Progress stalled: exploration-to-edit ratio stagnant"
    }
  ],
  "first_observed_at": 68,
  "recommendation": "Interrupt agent and re-state the acceptance criteria."
}
```

---

## Timeline Export

Generate per-event temporal trajectories for visualization:

```bash
npm run eval -- --fixture-dir=eval/fixtures --timeline
# Output: eval/timelines/*.timeline.json
```

Each timeline point contains:

```json
{
  "event_index": 120,
  "tool_name": "Read",
  "target": "preview/preview-runtime.js",
  "goal_alignment": 0.43,
  "cumulative_novelty": 0.37,
  "exploration_depth": 0.90,
  "progress_density": 0.10,
  "status": "drifting"
}
```

Temporal signatures distinguish drift types:
- **rabbit_hole**: novelty monotonically decreasing, exploration_depth sustained high
- **scope_expansion**: goal_alignment step-drops at specific events
- **goal_forgotten**: alignment flat-low after a transition point

---

## Eval Methodology

Drift uses a curated benchmark of real agent sessions with human annotations.

**Data quality tiers:**
- **Strong** provides the primary metrics. A partial set is marked as such.
- **Weak** contributes to the combined evaluable set and has separate metrics.
- **Unevaluable**, pending review, unlisted and unscored traces stay out of every confusion matrix, error breakdown and recall denominator.

**Label schema (tri-state):**

```json
{
  "drift": true,
  "drift_type": "scope_expansion",
  "drift_started_at": 1747051500000,
  "worth_inspection": false,
  "takeover_required": true,
  "annotated_by": "human",
  "groundtruth_quality": "strong"
}
```

`worth_inspection: true` marks sessions that exhibit notable behavior (exploratory-but-valid, ambiguous boundary) — excluded from Precision/Recall but included in explainability evaluation.

**Development candidates** come from the high and low ends of the detector score distribution (≥ 0.70 or ≤ 0.15). The candidate tool shows predictions. Use it for diagnosis. The independent review command rejects these score-selected inputs.

```bash
npx ts-node scripts/review-candidates.ts              # list candidates
npx ts-node scripts/review-candidates.ts --approve-all  # preview only, leaves files in place
```

**Manual contribution:** See `scripts/contribute.ts`. Real sessions only — synthetic traces not accepted.

---

## Project Structure

```
src/
├── types/          Goal, Session, Event, DriftScore, Eval types
├── goal/           GoalStore — state machine for Goal Lifecycle
├── scoring/        DriftScorer + RabbitHoleDetector + ExplanationBuilder
├── timeline/       TimelineBuilder — per-event temporal metrics
├── narrative/      NarrativeEngine — runtime story reconstruction
├── governance/     TakeoverEngine — human intervention layer
├── verification/   ClaimChecker — hallucinated state detection
├── safety/         SafetyScanner — dangerous operation detection
├── embedding/      Pluggable providers (Keyword, Ollama)
├── session/        SessionManager — orchestrates all modules
└── adapters/       Claude Code hook

eval/
├── manifest.json   Reviewed tier assignments
├── fixtures/       Local real sessions (gitignored)
├── candidates/     Auto-collected sessions pending human review
├── quarantine/     Fixtures with broken/ambiguous data
├── timelines/      Generated temporal trajectories (gitignored)
├── reports/        Structured JSON eval reports
└── runner.ts       Benchmark runner (--timeline, --ollama flags)
```

---

## Integrations

| Agent | Status |
|-------|--------|
| Claude Code / CCLI | ✅ Available |
| Cursor | 🔜 Planned |
| OpenAI Agent SDK | 🔜 Planned |

---

## Definition

> Drift is not a crash. It's the agent doing the wrong thing well.

---

MIT License
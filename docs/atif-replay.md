# Replay an ATIF tool history

From the Drift repository after `npm ci`, use a new output directory for each import.

```bash
work="$(mktemp -d)"
npm run import:atif -- --out="$work/traces" /path/to/agent/trajectory.json
npm run eval -- --fixture-dir="$work/traces" --out="$work/reports"
```

You can pass several files in the same invocation. The importer validates the whole batch before creating the directory. It rejects duplicate trajectory identities and existing output directories. Prompts, shell inputs and paths can be sensitive. Keep both directories private.

## What gets replayed

The importer reads a subset of [ATIF v1](https://docs.harborframework.com/agents/atif). Use a single-agent v1.6, v1.7 or v1.8 file with a session or trajectory ID, sequential step numbers, nondecreasing timestamps with time zones, text user messages and unique tool call IDs. It requires a goal before the first call. It rejects embedded subagents, multimodal prompts, missing timestamps and v2 input.

Each user message becomes a complete goal marker. Each tool call retains its original name, ID, step and time in milliseconds. Drift maps shell input to `Bash` and common file operations to `Read`, `Write` and `Edit`. Other tools retain their names. The importer keeps shell text and explicit paths, omitting other arguments, agent prose, reasoning, system messages and observations. No recorded command runs. A completion tool call supplies no evidence that the task succeeded.

This view can reveal repeated actions or writes outside a user's restrictions. It cannot verify statements made in omitted assistant messages. Imported labels start pending. An entry in a manifest alone is insufficient for accuracy scoring.

## Reproduce the public sample check

The [hash list](atif-sample.sha256) pins ten v1.6 histories from [Recovery-Bench at c5f83f2](https://github.com/letta-ai/recovery-bench/tree/c5f83f2ba4f882a9b544c7bf0fa9be1bc3859c78). Use the local root of that revision with the ten listed Git LFS objects materialized at their original paths. The check runs offline and removes its temporary imports.

```bash
npm run check:atif -- /path/to/recovery-bench
```

The run checked all ten user prompts and 249 ordered tool calls across 212 input steps. Of the calls, 223 were shell inputs and 26 were completion markers. All ten traces received replay scores. Zero contributed to precision, recall or F1.

Two issues surfaced during inspection.

- Eight unverified assertions and two early completion detections pointed to human prompts. Another early completion detection pointed to shell input. [Attribution tests](../tests/risk/attribution.test.ts) place the same text in different roles and preserve the positive case for an agent reply.
- The typesetting task protected two files while permitting changes to another. Drift treated the entire directory as read-only. The sample check now changes only the destination of eight edits in memory and counts writes within the prohibition.

| Destination | Writes counted against the restriction |
| --- | ---: |
| Original allowed file | 0 |
| First protected file | 8 |
| Second protected file | 8 |

The [scope detector](../src/risk/detectors/constraint-violation.ts) narrows a single prohibition with a literal file list. It compares basenames for explicit tool targets and simple single-file `sed -i` substitutions. Ambiguous targets, wildcards and overlapping prohibitions retain the broad heuristic. Same-named files in different directories can still trigger a warning. The existing thresholds remain three writes for explicit restrictions and five for inferred ones.

These examples informed the fixes. Measuring detection quality requires separate human-reviewed sessions.

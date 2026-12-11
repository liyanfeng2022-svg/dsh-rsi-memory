# dsh-rsi-memory

[中文](README.md) | English

A self-evolving memory and guardrail plugin for DeepSeek Harness (dsh): **memory is mounted read-only during a session to keep the KV cache intact, evolves silently in the background between sessions, and makes the agent repeat fewer of the same mistakes over time.**

It works out of the box: no extra API key (it reuses the models and credentials already configured in dsh), and it never touches your project repositories.

> This is a community plugin compatible with DeepSeek Harness. It is not an official DeepSeek project and is not endorsed by DeepSeek.

> **Language support:** signals extracted from your own words (repeated rules, explicit lasting requests, corrections) currently recognize **Chinese** phrasing only. Signals from avoidable tool errors are language-independent and work for everyone.

---

## How it differs from other agent memory plugins

| Aspect | Typical memory plugins (MCP Memory / vector summaries / in-session memory) | `dsh-rsi-memory` |
|---|---|---|
| **What memory is** | A single text file or knowledge graph that the model is trusted to follow | **An executable harness with several touchpoints**: declarative memory + tool pitfall guidance (`2_tool_guidance.json`) + dynamic skills (`skills/`) + synchronous tool guards (`tools.guard` / log-only shadow guards) |
| **Verification and contamination control** | The model writes memory mid-session, with no verification or rollback | **Evidence first, then adoption, with trial rollback**: friction is extracted from real sessions at zero token cost → a reviewer model gates each change (high-risk changes go to you) → after adoption, recurrence is tracked over 10 sessions and a change that makes things worse is rolled back with git |
| **KV cache and compaction** | Writing mid-conversation breaks the prefix cache, and memory is easily lost after compaction | **Mounted statically and read-only** into `systemPrompt.section` during the session: no added latency, prefix cache preserved, nothing lost on compaction |
| **Scopes and conflicts** | One global store that leaks between projects and often duplicates or contradicts `AGENTS.md` | **Three isolated scopes** (personal preferences / general guardrails / per-project domain; worktrees share a project, and `git init` keeps the project's memory) + read-only reference to `AGENTS.md` and MCP memory to avoid duplicates and conflicts |
| **Capacity and self-improvement** | No capacity management or measurement | A dedicated `~/.dsh/rsi` git repository + a 150-token cap per entry and compaction that does not loop on failure + stale-entry review + a weekly A/B self-improvement of the proposer based on review lessons |

---

## Installation

Requires Node.js 22.19+ or 24+, and dsh 0.2.0-rc.2 or later.

The plugin is not on npm yet. Install it from source:

```bash
git clone https://github.com/liyanfeng2022-svg/dsh-rsi-memory.git
cd dsh-rsi-memory
npm install && npm run build
dsh plugin --profile web add link:$(pwd)
```

Restart `dsh` to load it. To update, run `git pull && npm run build`, then restart `dsh`.

Once it is published to npm, `dsh plugin --profile web add dsh-rsi-memory` will also work.

---

## How it works

1. **Zero-token signal extraction**: when a session goes idle or ends, four kinds of friction are extracted:
   - natural-language rules you repeated across sessions (`user_repeat`)
   - explicit lasting requests (`user_statement`, such as 以后 "from now on", 每次都 "every time", 一律 "always", 记住 "remember")
   - interruptions and corrections (`user_correction`, including prohibitions given while interrupting, together with the tool call that was interrupted)
   - avoidable tool errors (editing a file before reading it, stale reads, `old_string` mismatches, repeating an identical call)
2. **Silent background proposal and review**: a single process holding a cross-process lease clusters the signals and proposes memory changes within a daily budget (200k tokens by default). Each proposal is checked for duplicates against existing memory, `AGENTS.md` and MCP memory, then gated by a reviewer model. High-risk changes (hard guards, personal preferences, general guardrails, conflicts with external memory, oversized entries) wait for your confirmation.
3. **Adoption, trial and self-improvement**: all memory lives in its own git repository at `~/.dsh/rsi/`. After adoption, recurrence is tracked over 10 sessions; a change that makes things worse is rolled back and recorded as a lesson. Files above 80% of their capacity are compacted automatically (with failure memory and a 24-hour retry limit). Every week, review lessons are used to A/B-test improvements to the proposer itself.

---

## Commands

| Command | Description |
|---|---|
| `/rsi-memory` | Show active memory, a recurrence summary, patches waiting for confirmation (with diffs), and entries that may be stale |
| `/rsi-remember <text>` | Add a lasting rule yourself (add `--user` to store it as a global personal preference) |
| `/rsi-forget <number or keyword>` | Delete a memory entry and record a lesson, so it is not learned again from old history |
| `/rsi-review` / `/rsi-approve <id>` / `/rsi-reject <id>` | Review, approve or reject pending patches and guards |

---

## Shadow guards and the effectiveness report

For rules that are already in text memory but that the model still tends to break, you can first set up a **log-only shadow guard** to measure how accurately it matches. Matches are only written to `~/.dsh/rsi/state/guard-hits.jsonl`; **nothing is blocked and no prompt is shown**.

Put an array of rules in `~/.dsh/rsi/projects/<project-key>/shadow_guards.json` (or the global `~/.dsh/rsi/invariant/shadow_guards.json`):

```json
[
  {
    "id": "ops-cmd-delivery",
    "description": "Log root / operations commands",
    "toolName": "bash",
    "field": "command",
    "regex": "(?:^|[\\s;&|(])(?:sudo\\b|systemctl\\b)"
  }
]
```

Run the offline report at any time. It makes no model calls and shows the understanding curve, a per-project breakdown, a per-entry Fisher test of recurrence, and shadow-guard hit statistics:

```bash
npm run rsi:report -- --rsi-dir ~/.dsh/rsi
```

---

## Optional configuration

Add a `config` block for `rsi-memory` in your profile's `cordis.patch.yml`:

```yaml
- id: rsi-memory
  config:
    budget:
      dailyTokens: 200000   # daily token cap for background work, 200k by default
    maxTokens: 32768        # output cap for a single call
    externalMemory:
      enabled: true         # read AGENTS.md and MCP memory as reference, on by default
```

---

## Privacy and security

- **Session excerpts are sent to the model**: when proposing and reviewing memory, redacted session excerpts (your words, tool call arguments, error messages) are sent to the model provider configured in dsh, and nowhere else.
- **Memory may contain details of your environment**, such as host addresses, SSH user names and directory paths. They are stored only in `~/.dsh/rsi/` on your machine, injected into the system prompt of relevant sessions, and therefore also sent to the model provider along with those sessions. Use `/rsi-forget` to remove any entry you do not want kept.
- It never reads `~/.dsh/.credentials.yaml` and never writes API keys or plaintext credentials to disk.
- Extracted friction samples, audit logs and guard hits are redacted before they are written to disk. Redaction is rule-based and cannot catch every format of sensitive data.
- Untrusted session data is isolated in `<untrusted_episode_data>` in proposal prompts, so it cannot be used to escalate privileges or weaken guardrails.
- All memory stays in `~/.dsh/rsi/`; the plugin never modifies your project repositories or their git state.

---

## Development

```bash
npm install
npm test            # unit tests
npm run typecheck   # type check
```

The integration tests and integration type check need a local deepseek-harness (dsh) source checkout, at `~/deepseek-harness` by default; set `DSH_ROOT` if it lives elsewhere:

```bash
npm run typecheck:integration   # first generates tsconfig.integration.json from the dsh source
npm run test:integration
```

`npm run rsi:bench` is an experimental offline evaluation. The replay benchmark is retired and its results are not evidence of effectiveness; rely on the recurrence report from `npm run rsi:report` instead.

---

## License

[MIT](LICENSE)

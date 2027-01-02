# dsh-rsi-memory

English | [中文](README.zh.md)

A self-evolving memory and guardrail plugin for DeepSeek Harness (dsh). It finds the places in your real sessions where you had to say the same thing more than once, or where the agent made the same mistake more than once, turns them into memory that applies to later sessions, and then keeps or reverts each piece of memory based on its measured effect. The longer you use it, the less you need to repeat yourself and the fewer mistakes the agent repeats.

- **Works out of the box**: no extra API key; it reuses the models and credentials already configured in dsh.
- **Stays out of the way**: all learning happens in the background after sessions. During a session, memory is mounted read-only, so the prompt prefix and the KV cache are not disturbed.
- **Leaves your code alone**: memory lives in its own git repository at `~/.dsh/rsi/`; your project repositories are never modified.

> This is a community plugin compatible with DeepSeek Harness. It is not an official DeepSeek project and is not endorsed by DeepSeek.

> **Language support:** signals extracted from your own words (repeated rules, explicit lasting requests, corrections) recognize **Chinese and English** phrasing. Signals from avoidable tool errors are language-independent.

---

## Contents

- [How it differs from other memory plugins](#how-it-differs-from-other-memory-plugins)
- [Installation](#installation)
- [What happens after you install it](#what-happens-after-you-install-it)
- [How memory improves itself](#how-memory-improves-itself)
- [Where memory lives and how it takes effect](#where-memory-lives-and-how-it-takes-effect)
- [How to tell whether it helps](#how-to-tell-whether-it-helps)
- [Commands](#commands)
- [Configuration](#configuration)
- [Privacy and security](#privacy-and-security)
- [Known limitations](#known-limitations)
- [Development](#development)

---

## How it differs from other memory plugins

| Aspect | Typical memory plugins (MCP Memory / vector summaries / in-session memory) | `dsh-rsi-memory` |
|---|---|---|
| **Where memory comes from** | The model decides what to remember during the conversation | Zero in-session cost: friction and verified server logins are extracted from logs at **zero token cost**, and lasting habits are distilled after idle sessions within a daily budget (every habit must match your verbatim quote) |
| **What memory is** | A piece of text or a knowledge graph that the model is trusted to follow | **Several forms**: declarative memory, tool pitfall guidance (`2_tool_guidance.json`), skills (`skills/`), tool guards (`tools.guard`) and log-only shadow guards |
| **Checks before writing** | Usually none | Static validation → deduplication and merging → a reviewer model checks each change (true, durable, right scope, helpful); high-risk changes go to you |
| **Checks after writing** | Once written, it stays | **Trial period**: recurrence of the targeted problem is tracked after adoption; a change that makes things worse is reverted automatically and recorded as a lesson |
| **Growth control** | Often no limit | Per-file token caps and a 150-token cap per entry; files above 80% of their cap are compacted; possibly stale entries are listed in `/rsi-memory`, not raised in conversations |
| **Does it improve itself** | No | **Self-correction**: checks habits against your own past words and server logins against connection outcomes (plus procedures against later runs when enabled); wrong entries are corrected or disabled, and one command undoes it |
| **Scopes** | One global store that leaks between projects | Three isolated scopes: personal preferences / general guardrails / per-project; worktrees of one repository share project memory, and memory survives `git init` |
| **Relation to existing rules** | Often duplicates or contradicts `AGENTS.md` | Reads `AGENTS.md` and MCP memory as reference only: rules already written there are not proposed again, and contradictions go to you |

---

## Installation

Requires Node.js 22.19+ or 24+, and dsh 0.2.0-rc.2 or later.

Install from npm:

```bash
dsh plugin --profile web add dsh-rsi-memory
```

Replace `web` with the profile you use (or omit `--profile web` for the default CLI profile). Restart `dsh` to load the plugin.

To install from source instead:

```bash
git clone https://github.com/liyanfeng2022-svg/dsh-rsi-memory.git
cd dsh-rsi-memory
npm install && npm run build
dsh plugin --profile web add link:$(pwd)
```

To update a source install, run `git pull && npm run build`, then restart `dsh`.

---

## What happens after you install it

| When | What the plugin does |
|---|---|
| When dsh starts | Initializes the memory repository at `~/.dsh/rsi/` (or reuses it) and mounts existing memory into sessions |
| About 60 seconds after start | **Scans past sessions** in `~/.dsh/sessions/`, extracts friction and queues it. The first scan covers all history and, within the daily budget, may take several days |
| When a session has been idle for 10 minutes or ends | Extracts that session's friction and queues it |
| Every 6 hours, and when new friction arrives | Runs an **evolution cycle**: propose → review → apply → evaluate trials → compact if needed |
| At the end of every evolution cycle | **Self-correction**: checks remembered habits against your own past words (step 9 below) |

You do not need to do anything. Decisions that are yours to make, such as patches waiting for confirmation, are listed in `/rsi-memory` without interrupting your conversations.

---

## How memory improves itself

Two loops work together:

- **Loop 1, improving memory**: find a problem in sessions → write it as memory → watch the effect → keep what helps, revert what hurts.
- **Loop 2, correcting memory's own mistakes**: an entry can go wrong when it is extracted, merged or compacted. The plugin keeps your own words behind every habit and checks the habit against them whenever it is new or has changed, so you do not have to notice and point out the mistake.

**What "RSI" in the name means.** What improves is the content of memory: it is learned from your sessions and corrected against evidence that does not come from the model, such as your own words or whether a connection worked. The way the plugin extracts and checks memory is fixed; it does not improve its own learning method in the background. So this is self-evolving memory, a step towards recursive self-improvement (RSI), not RSI in the strict sense.

```mermaid
flowchart LR
    S[Session logs] -->|zero-token extraction| E[Friction signals]
    E --> C[Clustering and queue]
    C --> P[Proposer<br/>drafts a memory patch]
    P --> V[Static validation<br/>dedup and merge]
    V --> G{Review gate}
    G -->|approved| A[Applied<br/>git commit]
    G -->|high risk| H[Waits for you]
    G -->|rejected| L[Review lessons]
    H --> A
    A --> T{Trial<br/>recurrence}
    T -->|worse| R[Reverted automatically] --> L
    T -->|effective or no change| K[Kept]
    K --> M[Capacity control<br/>compaction and stale review]
    L --> P
    K --> Q[Self-correction<br/>against your own words] -->|corrected or disabled| A
```

### Step 1: zero-token friction extraction

The plugin parses dsh session logs directly, without calling a model. It extracts these signals:

| Signal | Meaning | Example |
|---|---|---|
| `user_repeat` | A rule you repeated across sessions | Saying "give me a plan first, change things only after I agree" for the third time |
| `user_statement` | An explicit request to follow something from now on | "from now on", "every time", "always use …", "remember to …", "don't … again" (以后、每次都、一律、记住、不要再 in Chinese) |
| `user_correction` | You corrected the agent, or interrupted it with a prohibition | "That's wrong, I meant…", "That's not what I asked for", or interrupting with "only look, don't change the code" |
| `user_revert` | You reverted a change the agent made | — |
| `edit_unread` / `edit_stale_read` | Editing a file without reading it, or based on stale content | `file has not been read` |
| `edit_no_match` / `edit_multi_match` | `old_string` not found, or matching several places | `old_string was not found` |
| `repeat_tool_reminder` | Repeating an identical tool call | Issuing a command with exactly the same arguments again |
| `command_retry_chain` | The same command failing and being retried | The same install command failing repeatedly |
| `env_access_discovery` | Zero-prompt safe access map & repeated environment discovery (0 secrets stored) | `.env` variable names (values discarded), or custom toolchain/SQLite probes repeated across sessions |
| `stale_memory_recovery` | An active memory entry's path/port/identifier failed and recovered in-session | A remembered port or binary path failed and a new one succeeded → updates the stale entry via `replace_entry` |

Each signal keeps its evidence: your words, the related tool call and its (redacted) arguments, and which session and project it came from. Repeated calls to polling tools (such as `wait_agent`, or MCP `check_run` / `get_status` tools) are normal and are not counted as friction.

`user_repeat` and `user_statement` only become memories in sessions from before the plugin was installed, or when `extract` is turned off. Newer sessions are read whole by the model, which judges by meaning: a sentence on its own does not show that you were quoting someone else, or that a request was for this one file only.

#### Habits extracted by the model after a session

Rules only recognize fixed wording and miss requests phrased differently. So once a session goes idle, the model also reads a **redacted, condensed** copy of it and looks for habits you want kept:

- Every habit must quote your own words, and the program checks the quote. No match, no memory. What the agent said does not count.
- Habits you stated outright go through the review in step 5 and then take effect automatically. Inferred ones stay candidates until another session shows them again. Candidates never enter a prompt; `/rsi-review` lists them.
- When you ask for the opposite of an inferred habit in two separate sessions (for example "not this time"), the old habit is replaced and archived automatically; saying so once only waives it for that task.
- When you have to repeat something already in memory, that is logged as evidence that the entry is not working.
- Only sessions with new content since the feature was turned on are read; old sessions are not backfilled. Long sessions are read in parts and resume where they stopped.

#### How to log in to your servers

After an `ssh`, `scp` or `sftp` connection has worked, the plugin remembers how it was made: address, port, account, key file and jump host. The next session can then use it without asking you again.

- **The evidence is the connection.** Only a login that worked is remembered. When it stops working and another one works, the new one takes its place. While nothing else is known, it is marked as failed with the reason.
- **What you call a machine** ("the test server") is found by the model and must be your own words. Everything else is read from the commands without a model call.
- **No passwords.** If you still log in with a password, the assistant gives you the full `ssh-copy-id` command that sets up a key, but only when it needs you to type the password anyway; you run it in your own terminal. If `sudo` needs a password, you type it yourself.
- **It stays on this machine**, in `state/machine-access.json`, and is never synced or exported. `/rsi-memory` lists it, `/rsi-forget` deletes an entry, and `machineAccess.enabled: false` turns it off.

#### Which skill or command you mean (on by default)

Sometimes you ask for something by your own name for it, and the assistant opens several skills or fails a few times before it finds the right one. The plugin then notes one line: your wording, and the existing skill or command that did the job. Next time it goes straight there.

- **No skill is written or edited.** The line points to a skill you already have or, if none fits, to the command that worked.
- **Success is read from the execution log.** Only what really worked is kept. If the command later fails or the skill is gone, the line is no longer used; if another way works, it takes its place. A service that is temporarily unreachable does not count as a failure.
- Sessions without a detour use no model call for this. `/rsi-memory` lists the lines, `/rsi-forget` removes one, and `pointers.enabled: false` turns the feature off.

#### How to get a recurring task done (off by default)

In our tests this did not reliably save tokens, and right after a project changed, an outdated procedure cost some extra. So it is off; `procedures.enabled: true` turns it on.

Packaging, deploying or running a certain test suite often takes a few tries the first time. Once a session is idle, the model looks for such tasks in its execution log, and the plugin saves the steps that worked, how to check the result, and what was tried and failed as a dsh skill (`skills/rsi-how-<name>/`). The next time, the agent can follow it.

- **The log decides, not the model.** Every step must be a command that really ran in that session without an error, and at the end a check must have passed or you must have said the result is right. Anything else is not saved.
- **Only a one-line title is always loaded**; the text is read when it is needed. A project keeps at most 20; beyond that, the one unused for longest is archived.
- **It follows the project.** A procedure that fails when followed is marked; if it fails again in another session it is no longer offered; a way that works afterwards takes its place. The same happens when the agent saw that a step was out of date and got there with another command or one more step. Otherwise it is only replaced by a way with fewer calls and no fewer checks.
- **You can stop one, but your words never rewrite its steps.** Say that you no longer want it used and it is retired.
- Steps that contain a password or key are not saved, nor are tasks that only look something up. A step on a server says what to do there; address, port and key come from the logins remembered on this machine. `/rsi-memory` lists procedures and `/rsi-forget` deletes one.

### Step 2: clustering and the queue

One root problem can show up dozens of times, for example 45 edits made without reading the file first. Signals are grouped first, and **each group is proposed only once**, so tokens are not spent on the same thing repeatedly.

- Habit problems (editing before reading, `old_string` mismatches, repeating identical calls) and cross-project personal preferences are **merged across projects** and written to personal preferences or general guardrails.
- Project-specific problems (command retries, project requirements, reverts) are **grouped by project** and written to project memory.
- Each group keeps 3 to 5 representative excerpts as evidence, and remembers every source.
- Only medium- and high-severity signals enter evolution; low-severity ones are only recorded.
- The queue is ordered by severity and count, **recent problems first**, and handles one group at a time.

### Step 3: proposing a memory patch

The proposer (one model call) receives:

- the evidence excerpts for the group, isolated in `<untrusted_episode_data>` so the text inside is treated as data, not instructions;
- the current content of the target memory file;
- what you already wrote in `AGENTS.md` and MCP memory (read-only reference);
- past review lessons (which patches were rejected, and why);
- the proposer's addendum, if you have one (see the end of step 9).

It outputs a patch with a scope, a target file and an operation:

| Scope | Target | Purpose |
|---|---|---|
| `user` | `user/preferences.md` | Your personal preferences, applied in every project |
| `invariant` | `invariant/guardrails.md` | General guardrails, applied in every project (for example "read before editing") |
| `domain` | `projects/<project>/1_declarative_memory.md` | Project facts and conventions |
| `domain` | `projects/<project>/2_tool_guidance.json` | Tool pitfall guidance: how a tool tends to be misused and how to call it instead |
| `domain` | `projects/<project>/skills/rsi-<name>/SKILL.md` | Reusable procedures, offered to the agent as skills |
| `invariant` / `domain` | `reflex_guards.json` / `4_reflex_guards.json` | Tool guards that intercept specific calls before they run |

The operation adds an entry (`add_entry`), rewrites an existing one (`replace_entry`) or removes one (`remove_entry`). If the same rule is already written elsewhere, the proposer does not propose it again; if the new rule contradicts something written elsewhere, the patch carries a conflict marker.

### Step 4: static validation, deduplication and merging

Before a patch enters the pending area, it passes **static checks that do not call a model**:

- the structure is complete, the scope matches the target, and a rationale and evidence are attached;
- every tool name it mentions exists, and every regular expression compiles;
- the file stays under its token cap after the patch;
- it contains no keys, passwords or other secrets;
- **security monotonicity**: a patch cannot weaken permissions, approvals or guardrails, and a guard rule can only deny, never allow.

Several patches in one batch often say the same thing in different words. One model call finds such duplicates and merges them into one. A merged entry longer than 150 tokens is tightened first; if it is still too long, the decision goes to you.

### Step 5: the review gate

Every patch goes through the gate. **These kinds always wait for your confirmation** and are never approved automatically:

- tool guards, because they block tool calls;
- patches that conflict with `AGENTS.md` or MCP memory (only you can overrule what you wrote yourself);
- patches with an entry longer than 150 tokens;
- patches that would push a file over its cap (these also trigger a compaction).

Every other patch is checked by a **reviewer model**: is it true, is it durable, is the scope right, does it actually help? The reviewer also takes past review lessons into account, and decides:

| Decision | Result |
|---|---|
| Approve | Applied as proposed |
| Approve with edits | Applied in the reviewer's corrected wording |
| Reject | Not applied; the reason is recorded as a **review lesson** that the proposer and later reviews take into account |
| Unsure | Left pending until new evidence makes the group come up again |

Patches waiting for you are listed in `/rsi-memory` by waiting time, with the reason and a before/after diff. You are not reminded of them in conversations. Patches left for more than 30 days are moved to `pending/expired/`: not deleted, and not applied.

### Step 6: applying

An approved patch is written to its memory file, committed to the git repository at `~/.dsh/rsi/`, and recorded in the adoption ledger (`adoptions.jsonl`). **It takes effect from the next session**: a session in progress is not affected, so its prompt prefix stays stable.

### Step 7: trial period and automatic revert

Every automatically applied entry goes through a trial. The plugin follows the problem the entry targets and compares the **share of sessions affected by it**:

- before adoption: sessions in the same scope over the previous 90 days;
- after adoption: sessions from adoption until now.

After 10 sessions, it decides:

| Verdict | Condition | Action |
|---|---|---|
| Effective | The share went down, with a one-sided Fisher exact test p < 0.1 | Kept |
| No difference yet | No clear change | Kept and watched |
| Worse | The share went up, and at least 2 sessions after adoption had the problem | **Reverted automatically**: the entry is removed from its file, and the reason is recorded as a review lesson |

A revert is an ordinary git commit, so it can always be inspected or undone.

### Step 8: capacity control

Memory is injected into every relevant session; the longer it gets, the more context it takes and the less reliably it is followed. Every file therefore has a cap:

| File | Cap |
|---|---|
| `user/preferences.md` | 1000 tokens |
| `invariant/guardrails.md` | 1000 tokens |
| `projects/<project>/1_declarative_memory.md` | 1500 tokens |
| `projects/<project>/2_tool_guidance.json` | 1000 tokens |
| each `SKILL.md` | 2000 tokens |
| a single entry | 150 tokens |

- **Automatic compaction & hot-to-cold skill offloading**: when a file passes 80% of its cap (or when a newly approved patch would push it over budget), heavy multi-step procedural entries are offloaded into cold-tier on-demand `skills/rsi-offload-*/SKILL.md` skills first, and remaining settled entries are merged or tightened in one model call. Cross-scope deduplication removes redundant copies of global rules from project files while preserving intentional project overrides (`[本项目特例]`). Unused auto-generated skills with 0 invocations over 50+ subsequent sessions are automatically archived to `archive/skills/`.
- **No retry loops**: after a failed compaction, the file is not retried until its content changes, at most once every 24 hours per file; after 3 failures in a row it stops and `/rsi-memory` asks you to handle the file.
- **Stale-entry review**: entries recorded with a date and an expiry condition that are more than 30 days old, conditional entries ("until …") older than 14 days, entries of projects unused for 90 days, and entries whose recurrence got worse are listed as "may be stale". You decide whether to keep or remove them; the plugin never deletes them on its own.

### Step 9: self-correction, fixing memory's own mistakes

This is the second loop. When the plugin remembers a habit, it also keeps the words you said it in, in the memory repository (`evidence.jsonl`). At the end of every evolution cycle it checks habits that are new or have changed against those words. Entries you typed or approved yourself are left alone:

1. **Check**: does the entry contradict what you said, miss or add a demand, or did you change your mind later?
2. **Act**: an entry that can be fixed is corrected to match your words; one that never held is disabled; one that was about a single project is moved to that project.
3. **Undo**: every change is listed in `/rsi-memory` with the words it is based on. After `/rsi-restore <id>` the entry is not changed automatically again.

Only habits are checked this way. Whether a technical fact or a procedure is right cannot be judged from what the user said: procedures are judged only by later runs, and logins only by connections (see step 1).

If you merely mention a remembered habit again, the plugin does not make it stricter; `/rsi-memory` shows how often you mentioned it since.

The proposer's addendum (`~/.dsh/rsi/proposer-addendum.md`) is not changed in the background. To try a new one, run `npm run rsi:improve-proposer` by hand.

### Constraints on background work

- **Budget**: 200k tokens per day by default. When it runs out, background work pauses until the next UTC day and the next session tells you. 20k tokens of each day are kept for reviewing, so patches proposed that day can still finish the pipeline. Extracting habits and procedures has its own cap of 500k tokens per day; neither affects the other.
- **One process at a time**: when several dsh processes (web, desktop, another profile) share `~/.dsh/rsi`, a lease (`state/leader.json`) lets only one of them run background evolution. Sessions in the other processes are still learned from.
- **Auditable**: every model call is logged in `proposals/log/` (with token usage and duration); every review, merge and revert is recorded; every change to memory is a git commit.

---

## Where memory lives and how it takes effect

```
~/.dsh/rsi/                         # a separate git repository (optional personal git origin auto-syncs across machines)
├── PORTABLE_MEMORY.md              # auto-maintained, redacted personal profile for AGENTS.md / ChatGPT / Cursor / Claude; read it before sharing
├── user/preferences.md             # personal preferences (all projects)
├── invariant/
│   ├── guardrails.md               # general guardrails (all projects)
│   ├── skills/rsi-<name>/SKILL.md  # on-demand skills (offloaded long entries, or recurring procedures when enabled)
│   ├── reflex_guards.json          # global tool guards
│   └── shadow_guards.json          # global log-only shadow guards (optional)
├── projects/<project>/
│   ├── meta.json                   # project root, normalized git remote URL, and metadata
│   ├── 1_declarative_memory.md     # project memory (hot tier)
│   ├── 2_tool_guidance.json        # tool pitfall & safe access-map guidance
│   ├── 4_reflex_guards.json        # project tool guards
│   ├── shadow_guards.json          # project log-only shadow guards (optional)
│   └── skills/rsi-<name>/SKILL.md  # project on-demand skills (offloaded long entries, or procedures when enabled)
├── archive/skills/                 # unused low-ROI skills archived automatically
├── pending/                        # patches waiting for confirmation
├── proposer-addendum.md            # the proposer's addendum (changes only when you run the improvement by hand)
├── adoptions.jsonl / reviews.jsonl # adoption and review records
├── proposals/log/                  # audit log of model calls
├── state/                          # this machine only: remembered logins, lease, session summaries, guard hits, …
└── usage/                          # daily token usage
```

- **How a project is identified**: by the session's working directory. A git repository is one project, and all its worktrees share one memory; a plain directory is one project. After `git init` in a directory, the directory keeps its existing project memory.
- **How memory is injected**: when a session starts, the general guardrails, personal preferences, and the current project's tool guidance and project memory are mounted as read-only sections of the system prompt. Skills are offered through dsh's skill mechanism, and tool guards act through `tools.guard` before a tool runs. None of this changes during the session.

---

## How to tell whether it helps

Run the offline report at any time. It makes no model calls:

```bash
npm run rsi:report -- --rsi-dir ~/.dsh/rsi
```

The report includes:

- **Per-entry recurrence**: for every memory entry, the share of sessions affected by its targeted problem before and after adoption, with a verdict (effective / no difference yet / worse / not enough data). This is the main evidence of effectiveness.
- **Understanding curve**: per week, repeats and corrections per 100 interactive turns, and avoidable errors per 100 tool calls, combined with weights into an "understanding index". A week with fewer than 200 interactive turns is only marked "not enough data" and gets no index. Change requests during polishing work are counted separately and left out of the index.
- **Per-project breakdown**: the same rates before and after, for each project.
- **Shadow-guard hits**: how often each log-only shadow guard matched, and which calls it matched.

The top of `/rsi-memory` also shows a recurrence summary: how many entries are effective, ineffective, or lack data. For entries that exist but are not followed, it suggests rewriting them more specifically or turning them into tool guidance.

### Log-only shadow guards

Some rules are in memory, yet the model still tends to break them. For those, you can first set up a **log-only shadow guard** to see whether it recognizes violating calls accurately. Matches are only written to `~/.dsh/rsi/state/guard-hits.jsonl`; **nothing is blocked and no prompt is shown**. Once there is enough data and it proves accurate, you can consider turning it into a real guard.

Put an array of rules in `~/.dsh/rsi/projects/<project>/shadow_guards.json` (or the global `~/.dsh/rsi/invariant/shadow_guards.json`):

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

---

## Commands

| Command | Description |
|---|---|
| `/rsi-memory` | Show active memory, the recurrence summary, patches waiting for confirmation (with diffs) and entries that may be stale |
| `/rsi-remember <text>` | Write a lasting rule yourself, to the current project by default; add `--user` to store it as a personal preference. It skips proposal and review and is applied directly (caps and safety checks still apply), from the next session on |
| `/rsi-forget <number or keyword>` | Delete a memory entry and record a lesson, so it is not learned again from old sessions |
| `/rsi-restore <id>` | Undo a self-correction for good; ids are listed in `/rsi-memory` |
| `/rsi-diag` | Print a redacted diagnostic summary (versions, capacities, review/trial/compaction health) with no paths or memory text |
| `/rsi-review` | List patches waiting for confirmation |
| `/rsi-approve <id>` / `/rsi-reject <id>` | Approve or reject a pending patch |

---

## Configuration

Add a `config` block for `rsi-memory` in your profile's `cordis.patch.yml` (every field is optional):

```yaml
- id: rsi-memory
  config:
    autoPropose: true        # background evolution, on by default; false keeps memory unchanged and only mounts it
    budget:
      dailyTokens: 200000    # daily token cap for background work, 200k by default
      perEpisodeTokens: 200000
    extract:
      enabled: true          # let the model extract habits after a session; false uses rules only
      dailyTokens: 500000    # daily token cap for extracting habits and procedures, separate from budget
    selfCheck:               # correct habits against your own past words, procedures against later runs, logins against connections
      enabled: true
    procedures:              # save ways that worked as on-demand skills after a session (off by default)
      enabled: false
    pointers:                # remember which existing skill or command does what you ask for, one line each, no new skill (on by default)
      enabled: true
    machineAccess:           # remember on this machine how to log in to your servers, never a password
      enabled: true
    maxTokens: 32768         # output cap for one background model call
    idleExtractMs: 600000    # idle time before a session's friction is extracted, 10 minutes by default
    startupDelayMs: 60000    # delay before scanning past sessions after start, 60 seconds by default
```

The MCP memory file is located through the `MEMORY_FILE_PATH` environment variable, or else `~/.dsh-reference-memory.jsonl` (read only if it exists).

---

## Privacy and security

- **Session content is sent to the model**: extracting habits and procedures sends a redacted, condensed copy of the whole session (your messages, the agent's replies, tool call arguments, error messages, the last line of command output); proposing and reviewing memory sends redacted excerpts. This goes to the model provider configured in dsh, and nowhere else.
- **Memory may contain details of your environment**, such as host addresses, SSH user names and directory paths. They are stored only in `~/.dsh/rsi/` on your machine, injected into the system prompt of relevant sessions, and therefore also sent to the model provider along with those sessions. Use `/rsi-forget` to remove any entry you do not want kept.
- It never reads `~/.dsh/.credentials.yaml` and never writes API keys or plaintext credentials to disk.
- Extracted friction samples, audit logs and guard hits are redacted before they are written to disk. Near any mention of a password, and where something is asked for to log in or unlock, every word that could be one is hidden. Redaction is still rule-based and cannot catch every way of writing a password, and dsh keeps its own session logs, so use SSH keys instead of typing passwords into a chat.
- Untrusted session data is isolated in `<untrusted_episode_data>` in proposal prompts, so it cannot be used to escalate privileges or weaken guardrails.
- `AGENTS.md` and MCP memory are only read, never written, and their full text is never copied into the memory repository.
- All memory stays in `~/.dsh/rsi/`; the plugin never modifies your project repositories or their git state.

---

## Known limitations

- **Little data means slow verdicts**: effectiveness depends on the number of sessions. In a project with few sessions, most entries stay at "not enough data" for a long time.
- **Remembering is not the same as complying**: some rules are in memory, yet the model may still break them in long sessions. The recurrence report marks such entries "no difference yet"; you can watch them with a shadow guard first, then decide whether to turn it into a real guard.
- **The reviewer is a model**: it can be wrong. High-risk kinds always go to you, and automatically applied entries are protected by the trial period.
- **Language**: text-based signals recognize Chinese and English phrasing through fixed patterns. Other languages, and unusual wording in these two, are not recognized; English support is newer and has been checked on test cases rather than on months of real sessions.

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

Other offline tools:

| Command | Purpose |
|---|---|
| `npm run rsi:report` | Effectiveness report (no model calls) |
| `npm run rsi:external` | Show which `AGENTS.md` / MCP memory sources each scope reads, and entries that look like duplicates of them (no model calls) |
| `npm run rsi:probe` | Replay probe: at the moment just before a recorded problem, ask the model for its next action with and without a memory entry, and compare how often it repeats the mistake |
| `npm run rsi:improve-proposer` | Run one proposer-improvement round by hand |
| `npm run rsi:bench` | Experimental offline evaluation; the replay benchmark is retired and its results are not evidence of effectiveness |

---

## License

[MIT](LICENSE)

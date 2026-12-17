# Flowestra guide

The full reference behind the [README](../README.md).

## When to use it

Flowestra is for work where you want control over which model does what, and a record of it; it is not a way to make quick fixes cheaper.

- **Multi-step changes in one repository.** The orchestrator writes the spec, a Sonnet worker implements and tests, and the orchestrator reviews. In the [benchmark](BENCHMARK.md) this used 29–60% fewer Opus tokens than a plain session. Total tokens were 22% lower on the larger task and about even on the small one.
- **Long sessions and multi-part projects.** Workers do the reading and the edit/test loop in contexts that end, so the lead's context stays small instead of growing every turn.
- **Work across several repositories.** The work splits into parallel units, one per repository, and shared contracts and migrations get an Opus-level design and review by rule, while Sonnet writes each repository's part. In the benchmark's three-repository task, total tokens were about even with a plain session, Opus tokens 17% lower and wall-clock 29% shorter, at the same pass rate.
- **Changes where a mistake does real damage (migrations, security, auth, data deletion).** Their design and review are routed to Opus by rule (Sonnet writes the approved spec), and in the `full` workflow nothing is built before you approve a written design.
- **Teams or audits that need to know what was done and why.** Every brief, result and verdict is in the journal, and approved designs are in `.flowestra/decisions.md`.
- **Bulk mechanical work (searching, inventories, extraction, fix-until-green loops).** It goes to Haiku or Sonnet, in parallel where the units are independent.
- **Seeing how agents spend tokens.** The board shows each worker's model, current tool and real token counts; the Tokens tab splits the lead from the workers.
- **Keeping the top model for decisions.** The lead frames, routes and reviews; workers write.

**When not to use it**

- **A quick one-line or one-file fix.** The overhead and a worker's cold start buy you little; plain Claude Code is simpler.
- **Runs nobody will answer.** Approval and failed retries stop for you; state the approval up front, and expect a question if a writing unit fails twice.
- **Work that needs the built-in agent types (Explore, Plan, general-purpose and the rest).** They are unavailable while the mod is loaded.

## Limitations in full

- **Overhead on short tasks.** About 9k tokens of instructions ride on every lead request (mostly cached), and each worker starts cold. On a short task that about cancels the saving: the benchmark's small task came out even (+4% in dollars), while the larger and multi-repo tasks cost 16% and 5% less.
- **More output, and longer single-repository runs.** A worker writes and the lead reviews, so output rose 9–36% and single-repository wall-clock 15–16%.
- **Enforcement has edges.** The gate checks agent starts: it refuses off-policy workers, including an Opus worker that would write code. The lead's own edits are held to "Sonnet writes" by its instructions only, and workflow agents and skills that run their own agent are marked, not refused (see "What the gate does not check").
- **Unattended runs can stop for you.** `full` waits for your approval of the design, and in any workflow a writing unit that fails its one Sonnet retry stops and asks you.
- **Measured on short tasks.** 3 runs per cell, tasks of 2–10 minutes. Hours-long work is unmeasured, and the Tokens tab shows tokens, not dollars or what the work would have cost without the mod.
- **Journal caveats.** Briefs and results are stored as plain text (secret masking is best effort).

The pane is checked in the terminal; the desktop app shows a simpler view.

## Token cost, measured

Measured on 18 fresh sessions (Flowestra 0.17.0, Opus 5.5 lead, 3 runs per cell, median):

| Task | Without Flowestra | With 0.17.0 | Difference (total) | Cost (total) | Opus tokens |
|---|---:|---:|---:|---:|---:|
| Small: one fix | 1.00M tokens | 1.09M tokens | +9% (within spread) | +4% | −29% |
| Larger: three fixes | 3.47M tokens | 2.72M tokens | −22% | −16% | −60% |
| Three repositories, one shared contract | 1.81M tokens | 2.00M tokens | +10% (within spread) | −5% | −17% |
| Fixed cost per request | | | +9k tokens, mostly cached | | |

Delegation happens on its own: in all 9 runs Sonnet workers wrote every change, no Opus worker ran, and the lead edited no project file. The Opus share fell on every task. Total tokens fell on the larger task and were about even on the other two. In dollars at list prices, which weigh Opus and Sonnet tokens by their price, the larger task cost 16% less, the three-repository task 5% less and the small one 4% more. Output was higher on every task, by 9–36%. The three-repository task finished 29% faster, because its units ran in parallel. The tests passed in every run, including a hidden 40-test acceptance suite on the multi-repo task. The sample is small (3 runs per cell). The current version is 0.19.0: 0.19.0 added delivery modes, derived completion states, task budgets and an expensive-run guard; 0.18.0 added execution discipline (findings, budgets, delegation contracts, nested control, MCP failure handling and concise reporting); 0.17.1 changed only the rule workers follow when a brief leaves a high-risk decision open, 0.17.2 only how the journal index is rebuilt, and 0.17.3 added a second Opus reader for units tests cannot vouch for. None of them, 0.19.0 included, was re-measured; no benchmark run hit the changed rule.

**[Full benchmark: method, every run, benefits, limitations and when it's worth it →](BENCHMARK.md)**

## How it works

**Three tiers of workers.** The mod registers one worker type per tier, each with its model and its own return format:

| Worker | Model | Used for | Tools |
|---|---|---|---|
| `flowestra:haiku-worker` | Haiku | One read-only task: locate, extract, inventory. Its results are leads, never conclusions | Read, Grep, Glob |
| `flowestra:sonnet-worker` | Sonnet | Specified work in one repository and one area, with written acceptance criteria and a named check. Its results are drafts the orchestrator verifies | Read, Bash, Edit, Write, WebFetch, WebSearch |
| `flowestra:opus-worker` | Opus | Design, unknown root causes, and the design and review of cross-repository, security and migration work. It does not write project files | Everything the orchestrator has, except spawning agents |

Each tier's model can be switched off (see "Choose worker models" below); the tier's work then runs on another model, with the same tools and return format.

**Sonnet writes.** The orchestrator keeps the planning and the review: framing, the spec, routing, the checks and the final review. Every change to the project's files (code, tests, docs, config) goes to a Sonnet-tier worker, however risky: an Opus trigger such as a migration or a shared contract decides who designs and reviews the change, not who writes it. Task size decides how: a small task goes whole, tests included, to one Sonnet worker; a larger one is split by the files each unit owns, and units that write different files run in parallel. When the Sonnet switch is off, that work runs on Opus; only with Opus off too does the orchestrator write it itself. A writing unit that fails is not rerun on Opus: the orchestrator (or an Opus debug worker) finds the cause and tightens the spec, Sonnet retries once, and then you are asked. Designs go to an Opus worker only when they need code the orchestrator has not read. Worker returns are kept to about 250 words: the detail is in the diff and the journal. A unit that could pass its tests and still be wrong (concurrency, memory safety, timing, security, migrations, data deletion) gets a second reader: a fresh Opus worker, neither the designer nor the writer, reviews its diff against the spec before anything is built on it, in addition to the orchestrator's own review.

**A routing policy, in one place.** The mod adds a Model Routing Policy to the orchestrator's instructions: a procedure to run for every delegation (any Opus trigger? does the Haiku gate hold? does the Sonnet gate hold? otherwise Opus; writing always goes to Sonnet), what each tier's brief must state, what each tier returns, and how failures escalate upward. Its text lives in `hooks/policy.ts` and nowhere else.

**A gate that enforces it.** Before a worker starts, the board checks that a declared unit of work covers it, with a tier, a task type and an audit line of four parts: the task, the tier, the routing step that selected it, and what will catch an error. A worker with no such unit is refused. So are:

- the built-in agent types the tier workers replace (`Explore`, `Plan`, `general-purpose`, `claude`, `web-fetch`, `claude-code-guide`);
- forks, which would copy the whole conversation and run on the orchestrator's own model with no tier and no audit line;
- an agent started by another agent that no declared unit covers, and a built-in type started by another agent;
- a worker for a unit that was rejected, a third run of one unit at the same tier, a task type barred at a tier after two rejections in a session (writing at Sonnet is never barred), and an Opus unit that would write project files (edit, implement, tests, fix, docs);
- a resumed worker (a message sent to a finished one) whose unit was rejected, whose task type has since been barred at its tier, or whose tier's model has been switched off since it started;
- a worker whose unit names a spec file or a context item that does not exist.

**When the gate itself fails.** A check that fails with an error does not block the session: by default the spawn starts unchecked. The refusals that need no board state (forks, the replaced built-in types, a model a worker may not run on) are still made. Each failure is shown: the board's status line reads `gate [degraded · 2 failed]` until the mod loads again, the session log and the audit file record it, and the orchestrator is told in the board's answer. To refuse spawns instead while the gate cannot check them, set "When a worker can't be verified" to `block` in `/config`; a fault in the mod then stops all delegation until it is fixed.

**What the gate does not check.** The gate sees an agent when Claude Code asks the mod before starting it. These agents run with no unit, no tier check and no audit line; each is marked on its card (`ungated: …`), in the session log, in the board's answer and, except the unseen ones, in the audit file:

- **Workflow agents.** The agents a Workflow script starts. They run on the model the script names, or on the main session's model when it names none. The Workflow tool is used only when you ask for it.
- **Skills that run in their own agent** (`context: fork` in the skill). Claude Code starts these without asking any mod, so the gate cannot refuse them; the board shows the agent once it appears, marked `unseen`. Agents that such an agent starts are checked.
- **Agents started before the board loaded**, for example when the mod is turned on mid-session: also `unseen`.
- **`statusline-setup`**, the settings utility behind `/statusline`: exempt.
- **A resumed agent that no unit covered**, such as one of the above.

A resumed tier worker is checked again (above) and is not counted as another run. Agents started by other agents are held to the same rules as the orchestrator's: a declared unit, named in the call.

**Context instead of forks.** A unit can name up to eight things its worker needs from earlier work: a file (optionally one `#heading` of it) or an earlier unit's journal entry. The mod places their text in the worker's brief, so the worker never needs the orchestrator's conversation. When a task works in another repository, the worker runs in that repository's folder and is given its `CLAUDE.md`.

**A work journal.** Every covered delegation is written to disk as it starts, finishes and receives its verdict:

```
~/.claude/flowestra/journal/
  index.md                           one line per repository
  <repo>/index.md                    one line per task
  <repo>/<task>/index.md             one line per phase, plus the task's state file
  <repo>/<task>/<phase>/index.md     one line per delegation
  <repo>/<task>/<phase>/<entry>.md   the audit line, the brief, the result, the verdict
```

The mod writes it mechanically from what it sees; no model writes summaries for it. Index lines are capped at 160 characters, so the indexes stay small however long the work runs, and several sessions can write to the same journal at once.

**What it holds.** The journal stores every brief and every result in plain text files under your Claude Code config folder. Whatever a brief or a result contains is in it: source code, file contents, command output, and any credential or private text that passed through them. The mod sends none of it anywhere; a journal entry you name as a unit's context is placed in that worker's brief, which goes to the model like any prompt. With "Mask secrets in the journal" on (the default), text that looks like a known kind of credential is replaced by `[redacted:<kind>]` before it is written. This is best effort: a secret in any other form is stored as written. Masking covers briefs, messages and results; the one-line routing reason the orchestrator writes for each unit is stored as written. "Journal content" can keep only the head and tail of each brief and result, or none of them. Nothing is ever deleted on its own: the only way to delete is `/journal prune`, confirmed by your own typed command, and it removes only the mod's own journal and audit files under your Claude Code config folder. Deleting does not remove copies in backups of your home folder. Treat the folder like your shell history: do not commit, sync or share it.

## Install in detail

At the prompt of a Claude Code terminal session:

```
/plugin install flowestra --marketplace Osanchez/Flowestra
```

Answer `y` to add the marketplace, then choose a scope (the user scope makes it available in every project).

From a shell:

```
claude plugin install flowestra --marketplace Osanchez/Flowestra
```

In the desktop app: click **+** next to the prompt box, then **Plugins**, **Add marketplace** with `Osanchez/Flowestra`, then **Add plugin**.

The pane opens by itself when workers start. `/board` opens or closes it. `/board tokens` opens it on the Tokens tab.

`/journal` shows the journal's size and settings. `/journal prune <days>` shows which closed tasks and audit files are that old and what deleting them would free; nothing is deleted until you type the confirmation it prints, which only works when you type it yourself. Open tasks are kept; one you abandoned can be deleted by name with `/journal prune task <repo>/<task>`. `/journal check` finds entries missing from the indexes, restores damaged task state files from their backup, and rebuilds the indexes. It deletes only task folders and audit files inside the mod's own `flowestra` folder in your Claude Code config folder, never anything in a project, and where it cannot delete (outside the terminal, or on Windows) it lists the folders for you to remove.

**Requirements.** A Claude Code build that supports mods (plugins with a hooks module). Flowestra was built and tested on Claude Code 2.1.325, with an account that can use the worker models you leave switched on (Opus, Sonnet and Haiku by default).

## Setting it up in your repository

Installing the mod gives the main session the routing policy, the workers, the gate, the board, the journal and, by default, the orchestrator workflow. No `CLAUDE.md` is needed.

1. **Choose a workflow.** Open `/config` and set the row "Workflow" (the install screen shows it too). It applies from the next session.

   | Value | What the main session gets |
   |---|---|
   | `full` (default) | The orchestrator role and the whole workflow: frame, design (by an Opus worker when it needs code the orchestrator has not read), design review, your approval before anything is built, the approved spec written to `.flowestra/decisions.md`, execution in waves, test, review |
   | `light` | The orchestrator role only: delegate to the tier workers, brief them, review what comes back. No approval gate and no decisions file |
   | `off` | Only the routing policy and the board instructions, for a workflow you write yourself in your own `CLAUDE.md` |

2. **Choose worker models.** Open `/config` and set the rows "Opus workers", "Sonnet workers" and "Haiku workers", all on by default. The routing does not change; only the model that runs a tier. The main session's model is never changed. The first model in a tier's list that is on runs it (1 = on):

   | Opus | Sonnet | Haiku | Opus tier runs on | Sonnet tier runs on | Haiku tier runs on |
   |---|---|---|---|---|---|
   | 1 | 1 | 1 | Opus | Sonnet | Haiku |
   | 0 | 1 | 1 | Sonnet | Sonnet | Haiku |
   | 1 | 0 | 1 | Opus | Opus | Haiku |
   | 1 | 1 | 0 | Opus | Sonnet | Sonnet |
   | 0 | 1 | 0 | Sonnet | Sonnet | Sonnet |
   | 1 | 0 | 0 | Opus | Opus | Opus |
   | 0 | 0 | 1 | refused | refused | Haiku |
   | 0 | 0 | 0 | refused | refused | refused |

   When no model is on for a tier, work routed to it is refused and the orchestrator does it itself or asks you. A change applies from the next session.

   **Effort.** The rows "Opus effort", "Sonnet effort" and "Haiku effort" (`default`, `low`, `medium`, `high`, `xhigh` or `max`; `default` by default) set the effort of the workers and leads that run on that model. The effort follows the model: with Sonnet off, Sonnet-tier work runs on Opus at the Opus effort. `default` leaves the effort to Claude Code. The main session's effort is never changed. A change applies from the next session.

   "When a worker can't be verified" (`start anyway` by default): `block` refuses a worker the gate could not check instead of letting it start unchecked.
3. **Choose how much is said, and how deep workers may nest.** Open `/config`. "Communication" is `concise` by default: results, not narration, with empty report sections left out and a message to you at milestones, blockers, decisions and completion. `normal` allows short progress notes; `verbose` explains progress and reasoning as work goes. Critical errors, safety information and unresolved correctness concerns are never shortened. "Nested worker depth" is `1` by default: a worker whose unit allows it may start workers that start no more. `2` or `3` is the deepest any unit may allow. Nesting stays off for every unit that does not carry `delegate`. A change applies from the next session.
4. **Choose what the journal keeps.** Open `/config` and set "Mask secrets in the journal" (on by default) and "Journal content" (`full` by default, or `capped`, or `index`). A change applies from the next session. Nothing is deleted automatically; see `/journal` below.
5. **Approved designs go to `.flowestra/decisions.md`** (`full` only). Each approved design is a dated entry in that file at the project root, and worker briefs point at that entry. Commit the folder or add it to `.gitignore`, as you prefer.
6. **Add project constraints, if any.** A project's `CLAUDE.md` can list resources its work shares (one test database, one device, one editor) and can send a kind of work to a higher tier than the policy would. It should never send work to a lower one: the policy is the only source of routing rules.
7. **Start working.** Ask for something that needs more than one step. The orchestrator opens a task, declares its units and spawns workers, and the board shows them.

What a declaration looks like, through the `AgentBoard` tool the mod registers:

```json
{
  "taskId": "rate-limit",
  "task": "Add rate limiting to the API",
  "phase": "executing",
  "wave": 1,
  "units": [
    {
      "id": "find",
      "label": "Locate call sites",
      "wave": 1,
      "tier": "haiku",
      "kind": "locate",
      "audit": "find every call site of the request handler | haiku | step 2: Haiku gate holds: exact symbol and scope pinned, checkable by re-running the search | I read the cited lines"
    },
    {
      "id": "build",
      "label": "Implement the limiter",
      "wave": 2,
      "dependsOn": ["find"],
      "tier": "sonnet",
      "kind": "implement",
      "audit": "implement the limiter from the approved spec | sonnet | step 3: Sonnet gate holds: one area, criteria in the spec, tests named as the check | the tests, then my review",
      "spec": ".flowestra/decisions.md",
      "context": ["rate-limit:find", "/path/to/repo/.flowestra/decisions.md#Rate limiter"]
    }
  ]
}
```

A worker is linked to its unit by the Agent call's `name` (the unit id) or, where the Agent tool takes no name, by a description equal to the unit's label (or to the label as first sent, before the board shortened it).

## The `AgentBoard` tool

Send board updates with the next real action (a unit may be declared in the response that spawns it); a call on its own costs a request.

| Field | Meaning |
|---|---|
| `taskId` | The task this update is about. A new id opens a task, an open id switches to it, and a known id from an earlier session resumes it from its state file |
| `task` | The task's one-line title |
| `repo` | The repository or folder the task works in (default: the session's) |
| `phase` | analysis, design, approval, executing, testing, review or done; moved to executing by the board when a writing unit starts |
| `wave` | The wave of workers running or about to start; raised by the board when a later wave's worker starts |
| `units` | The full list of the task's work units (it replaces the previous list) |
| `close` | `true` closes the active task |
| `findings` | Things a worker noticed outside its brief, each with a class (blocking, relevant, deferred or unverified), a note and, for blocking ones, the units it holds. Sent on their own, they update by id |
| `mark` | Sets verdicts (accepted, rejected) or states (pending, done, failed) by unit id without resending the units list |

Each unit has an `id`, a `label` of one to four words (a longer one is cut to its first four), a `wave` and optional `dependsOn`. A unit a worker carries out also has:

| Field | Meaning |
|---|---|
| `tier` | opus, sonnet or haiku: what the routing procedure selected |
| `kind` | The task type. Haiku: locate, extract, inventory. Sonnet: those and execute, edit, implement, tests, fix, explore, summarize, review, docs. Opus: all of those and design, debug |
| `audit` | `<task> \| <tier> \| <routing step and conditions> \| <what catches an error>` |
| `verdict` | accepted or rejected, sent once the orchestrator has checked the result. A rejection can later be corrected to accepted, which withdraws the failure |
| `spec` | The approved spec the unit builds from; its worker is refused while the file does not exist |
| `context` | Up to eight files or earlier units whose text is placed in the worker's brief (32,000 characters an item, 96,000 in all) |
| `check` | targeted, integration or full: how much of the checks the unit's result stands for. A verdict waits until the result is in |
| `resource` | One to four names of shared things the unit uses (a database, a device); units naming the same one do not run at the same time |
| `budget` | A limit on the unit: `minutes`, `attempts` and/or `tokens`. Past it the worker's next tool call is refused and it reports what it has |
| `investigate` | Lets the unit look into a finding: the question, why it is worth it and when to stop. Needs a budget with minutes and attempts |
| `delegate` | Lets a sonnet or opus unit start nested workers: how many, and how deep (up to the "Nested worker depth" setting) |

A unit the orchestrator carries out itself has no tier and takes `declared` (pending, done or failed) instead.

**Adjustments instead of refusals.** Free text that is too long is shortened, not refused: a label to its first four words; the task, a finding's note, the audit line and the delivery's run, limits and shortfall to their maximum, ending in `…` (an audit line keeps its four parts; the longest is shortened). A `mark` of an id that is not a unit of the task is skipped and the rest applies; a `delivery.renew` of a budget that is not spent is ignored. Each adjustment is one line in the tool's answer, for example `adjusted: unit "c0b" label shortened to 4 words: "Check K13 R7 F6"`, and an update whose only content was skipped still succeeds. Budget numbers, ids, enums, paths and `ran` stay strict, and every approval, spec, dependency, blocking-finding and phase-done refusal stays.

## Delivery modes (0.19.0)

A task that changes code carries a delivery record: a mode, a derived state, budgets and the text of how to run the result. A task without one behaves as in 0.18.0. The record is attached when a task with a writing unit first reaches `executing`, or when an update sends `delivery`.

**Modes.** The "Delivery mode" setting (`experimental` by default) is the mode a task starts with; the orchestrator may set a task's own mode with `delivery.mode`. After work has started, a mode change is refused unless you have answered since the mode was set. Experimental delivery is not approval to merge or release; the project's own rules for that still apply.

**Completion states.** The state is never sent: it is derived from the task's units, findings and `run` and `limits` text. Each level needs all the levels before it.

| State | What it needs |
|---|---|
| `none` | Nothing yet |
| `implemented` | At least one unit; every unit that is not a check and not an investigation finished and accepted; no open blocking finding |
| `buildable` | An accepted check unit that `proves` build |
| `safe-to-run` | An accepted check proving critical; no open or unresolved blocking finding (an isolated one with a pre-existing, environmental, infra or out-of-scope cause does not count); `run` and `limits` given, `limits` naming every open correction and every isolated finding |
| `validated` | An accepted regression check (integration or full); no open correction finding |
| `production-ready` | Mode `production`; an accepted release check (full); an accepted review; no open relevant or unverified finding |

A check counts only while it is fresh: a source write after it ran makes it stale. A check unit without a tier that the orchestrator marked done cannot be verified, and the record flags it as self-declared.

| Mode | `phase: done` needs | Full check before implemented | Benchmarking before implemented | Budgets |
|---|---|---|---|---|
| `experimental` | safe-to-run | refused | held unless `Profile:` | smallest |
| `standard` | validated | refused | held unless `Profile:` | middle |
| `production` | production-ready | allowed | allowed | largest |

**The light path.** The units that must be finished for `implemented` are every unit with a writing kind and every unit that is neither a check nor an investigation. A writing unit that also carries `check` and `proves` counts both as implementation and as proof, so one Sonnet unit "implement + tests" with `check: targeted` and `proves: ["build", "critical"]` can take a small task to safe-to-run on its own.

**Budgets.** Per task, by mode (the setting "Delivery budgets" scales them: `tight` is half, `default` as listed, `generous` double, never below 1):

| Budget | experimental | standard | production | Counted |
|---|---:|---:|---:|---|
| investigations | 2 | 4 | 6 | first start of an `investigate` unit |
| reviews | 1 | 2 | 3 | first start of a review unit not proving critical |
| remediation | 3 | 5 | 8 | first start of a unit with `remedies` |
| remediation per finding | 2 | 2 | 3 | attempts on one finding |
| expensive runs | 6 | 10 | 16 | integration or full checks not proving critical; expensive commands |
| blocking operations | 2 | 4 | 6 | `onPath` units others wait on; `Blocking:` commands |
| nested workers | 4 | 8 | 12 | nested workers under the task's units |

A spent budget refuses the next such start with the choices: deliver, defer, isolate or escalate to you. To go on, the orchestrator sends `delivery.renew` for that budget; it cannot raise its limits otherwise. Checks that prove critical are exempt: critical correctness is never held back by a budget, and a budget never unlocks a state.

**Closing.** In a delivery task, `close: true` while the state is below the mode's required state and the phase is not `done` is refused unless the task has `delivery.shortfall`, sent in the same update or earlier. No user turn is needed: closing is abandonment, and it is recorded in the journal and in the audit line `| delivery | <task> | closed at <state>: <reason>`. Setting `phase: done` below the required state needs a shortfall recorded before your last turn.

**Guard holds.** The tool-call guard holds these commands, and each is released by a description that starts with a prefix and a reason:

| Held | Released by |
|---|---|
| A command that clears reusable build output (clean, `--no-cache`, removing a cache or build folder) | `Invalidate:` |
| Benchmarking or profiling before the task is implemented | `Profile:` |
| An expensive build, suite, launch or profile run from the lead whose description does not say what it expects (the word "expect") | Say it, for example "Full suite, expect all pass" |
| A build or suite already run in the same folder with no source change since, within four hours | `Rerun:` |
| A foreground expensive command while units are ready to start | Run it in the background, or `Blocking:` and what waits on it |

**How the guard reads a command (0.20.0).** Only what the command line runs is classified. The command is split at `;`, `&&`, `||`, `|`, `&`, newlines and the inside of `$(...)`, backticks, `(...)` and `{...}`; comments, heredoc bodies and here-strings are not read (a heredoc fed to bash, sh, zsh or ssh is read as commands), nor quoted text holding spaces. `sudo`, `env`, `time`, `timeout N`, `xargs` and similar wrappers are skipped, and `bash -c`, `eval` and the remote command of `ssh` are read as commands. A segment headed by a reading or file tool (cat, sed, grep, ls, cp, echo, git, gh, jq and the like; `python -c`) is never held. `bench` or `--profile` counts only where it names what runs, so a file or commit message that mentions a build, a suite or a benchmark is not held. The earlier rule that a launch or profile run needs a timeout is gone: a foreground command already has Claude Code's default timeout.

A full check unit started from the lead while other units are ready runs in the background, and the lead is told when it ends. After a compaction the lead is handed the delivery state, so it does not lose it.

**New `AgentBoard` fields.**

| Field | Meaning |
|---|---|
| `proves` (unit) | With `check`: one to four of build, critical, regression or release: what the accepted result shows |
| `onPath` (unit) | `{why, alternative}`: what waits on an expensive unit and why nothing existing serves. A check, review or resource-holding unit that others depend on needs it |
| `remedies` (unit) | The finding id the unit fixes. Tier units only |
| `justify` (unit) | `{reason, finding}`: why a review past its budget, or a check whose proof is already held, is needed. Tier units only |
| `cause` (finding) | introduced, pre-existing, environmental, infra, test-assumption or out-of-scope. A finding the change introduced is fixed, not isolated or deferred |
| `decision` (finding) | isolate, defer or escalate. A decided finding is not remedied further; an escalated one waits for your answer |
| `ran` (unit) | For your own no-tier check unit: the exact command you ran, 1 to 400 characters. It is verified against a passing run of that command since the last source change; without it the check counts as self-declared |
| `delivery` | `{mode, run, limits, shortfall, renew}`: the mode, how to launch the result (flags included), what is left unvalidated, why it ends below its mode's state, and a spent budget to renew |

Findings gain the class `correction`. A finding whose remediation budget is spent and whose fixing units are not running is marked unresolved, and reopens only after you answer.

**Repository command patterns.** A repository can name its own expensive commands in `<folder>/.flowestra/expensive.json`:

```json
{ "build": ["^make all"], "suite": ["\\bpytest\\b"], "launch": [], "profile": [], "invalidate": [], "inventory": [] }
```

The keys are `build`, `suite`, `launch`, `profile`, `invalidate` and `inventory`; each holds a list of regex sources, compiled case-insensitive. The built-in classes come first; the repository's patterns are tried only when none matches, against each segment the guard reads (see above), in the order invalidate, build, suite, launch, profile, inventory. Invalid JSON, unknown keys, non-strings, sources that do not compile and sources over 200 characters are ignored, and at most 50 patterns are kept in all. The file is read once per folder; a missing or unreadable file adds nothing.

**Limitations of delivery tracking.**

- **L1 Artifacts.** No view of build caches or outputs. Reuse is by command text + spawn folder + a source-write counter (Edit/Write/NotebookEdit success, and non-read-only Bash that is not itself a build/suite/launch/profile command). Edits outside Claude Code are seen through a git fingerprint in git repositories; outside git, as before. `Rerun:` overrides a wrong hold.
- **L2 Background shells.** Completion and exit status are not observable, so background Bash runs are never evidence and never reused.
- **L3 Self-declared checks.** A self-declared check with `ran` is verified against a passing run of that exact command since the last source change; without `ran`, or without such a run, the state record flags it `selfDeclared` and the journal shows it.
- **L4 Free text.** `onPath`, `justify.reason`, `run`, `limits`, `shortfall` are checked for presence, length and (for limits) named finding ids, never for truth.
- **L5 Risk.** Flowestra cannot classify a change as routine or high-risk.
- **L6 No stop.** The mod can start, list and register agents but not stop one: a budget stop is a denial of further tool calls, not a kill.
- **L7 User consent.** A user turn is a prompt submitted from the composer or the bridge, not a slash command, not a meta prompt. It proves the user was in the loop after the event, not that the user agreed.
- **L8 Classification.** Command classes are patterns plus measured duration; an unknown build tool is expensive only after one run of 60 s or more, unless the repository lists it in `.flowestra/expensive.json`.
- **L9 Shared hardware.** Only `resource` names on units are honoured; a GPU used by a Bash command is unseen.
- **L10 Prompt-only items:** when to message the user, flag design, merge/release approvals, not reopening approved decisions, the "does this advance delivery" test before delegating.
- **L11 Reload.** The guard ledger is kept in session state and survives a reload. Task counters live on the slot and survive reloads and new sessions.
- **L12 Folders.** A worker's folder is its spawn cwd; a `cd` inside the command is part of the command text, a `cd` in an earlier call is not seen.
- **L13 Compaction.** The state message depends on the compaction hook; a `precompute` compaction is passed through untouched (its result could be stale).
- **L14 Proof of work.** Evidence is "an accepted unit that claims to prove X"; the orchestrator's verdict (policy section 7) is the check on that claim.
- **L15 Close.** A delivery task can be closed below its mode's state with a recorded shortfall; closing is abandonment, recorded, not a delivery.

## The Agent Board

The pane is a flow diagram, top to bottom: the lead's box, the plan box (phase, wave, units finished), a row of Haiku workers whose results are leads, and a row of Sonnet and Opus workers. A card's own done state shows that its result is in.

- **Colours by tier:** Haiku magenta, Sonnet blue, Opus lavender. A finished card turns green, a failed one red.
- **Live cards:** each shows its model and task type, a moving bar, its current tool, elapsed time and tokens in and out. Dots travel along the rails as work goes out, and back from the leads row. Token counts are real, never estimated. When a tier ran on another model because its own is switched off, the card reads, for example, opus→Sonnet 5.5 · design and keeps the tier's colour.
- **Nothing slides past unchecked:** a finished Haiku or Sonnet card stays in its row, reading `lead · unchecked` or `draft · unchecked`, until its verdict is recorded.
- **Header:** the top row holds the title AGENT BOARD and the two tabs, and under it a row reads `task <id>`, how many other tasks are open and the task line. The title is left out below 32 columns.
- **Tasks:** that row shows the active task and how many others are open. Counts follow the active task; a worker of another task that is still running keeps its card, marked with that task's id.
- **Session log and detail:** below the diagram, a log of spawns, audit lines, verdicts and task changes. Click a card for its brief, routing and tools in flight.

On a narrow terminal a one-line row above the prompt stands in for the pane.

## Token figures

The pane has a row at the top with the title and two tabs, **Board** and **Tokens**. Click one, or press its key: `b` for Board, `t` for Tokens. Keys only reach the pane once it holds the keyboard: press ctrl+x then tab, or click in it. `/board tokens` opens the pane on the Tokens tab (and leaves it open if it is already open); it answers in one short line and writes nothing to the transcript or to the model. When the terminal is too narrow to place the pane, the answer says the tab will show once it is wide enough. In the desktop app's widget seat there is no tab row and the Board is always drawn.

A line under the status line on the Board tab still shows this task's tokens: the lead's and the delegated workers', and the share delegated.

The Tokens tab has two scopes, switched with the buttons on its header or the keys `1` (this task) and `2` (every task since the board started). It shows when counting started, how the tokens split between the lead and the delegated workers, bar charts of tokens in and out by model, a table of the workers (at most 12, then one line summing the rest), what each brief and answer carried, the length of Flowestra's own text in the lead's prompt, in characters, and notes. A worker that ran on another tier's model is marked, for example `incl. 1 opus-tier`, or with `*` and a key line when the pane is narrow. Runs whose unit was rejected, and repeated runs of a unit, are marked. Where some counts are partial, values read with a leading `≥`, their bars are dim, and no percentage is shown. The tab fits what it can to the width: below 24 columns it shows labels and values only, with no bars. Tall tabs scroll with the pane.

What is counted: every model request the board saw, with the four numbers the API reports (new input, cache writes, cache reads, output), by the model that answered. "in" adds new input, cache writes and cache reads; cache reads are counted at full size and never weighed. The lead's tokens are split by the task that was active at each request. Counts start when the board starts (session start or /clear) and live in memory only.

What it cannot tell you: how many tokens the same work would have used without Flowestra. There is no run without it to compare with, so the tab shows no comparison and no score. A worker's requests are extra requests; what delegation gives is a smaller lead context, and the tab shows both sides. Requests outside agent turns, such as compaction summaries and the engine's own side requests, may not be counted, and a resumed session starts from zero.

## Where files live

Flowestra keeps its files under Claude Code's config folder: the `CLAUDE_CONFIG_DIR` environment variable when it is set, otherwise `~/.claude`.

| Path | What |
|---|---|
| `<config>/flowestra/journal/` | The work journal |
| `<config>/flowestra/audit/<session id>.log` | One line per delegation that started in that session, one per agent that started ungated (`!ungated`), and one per gate failure (`!gate-error`) |
| `<config>/flowestra/prune.log` | One line per task or audit file deleted from the journal: names and sizes, never content |

The board's answer to opening or switching a task states both paths.

Each task folder also holds state.bak.json, a backup of its state file. The workflow may ask workers to write design drafts under <config>/flowestra/drafts; the mod does not write or delete that folder.

## Things to know

- **Briefs and results are stored in plain text** on your machine (see "What it holds" above). Masking is best effort. Nothing is deleted unless you run `/journal prune` and confirm it yourself.
- **The built-in agent types listed above are unavailable** while the mod is loaded, to the main session and to every agent it starts. A skill that starts agents through the Agent tool is refused unless a unit covers each one; a skill that runs in its own agent is not checked (see "What the gate does not check").
- **The gate governs agent starts, not everything a session does.** It checks the agents Claude Code tells mods about; the exceptions above are shown, not refused, and a fault in the mod lets spawns through unchecked unless "When a worker can't be verified" is set to block. Every such case is on the board and in the audit file.
- **Other mods that start agents of their own** go through the same gate, and are refused unless a unit covers them.
- **Polling is held.** A read-only call that returned the same result twice in a row is refused for up to 120 seconds. `Read` calls, denied calls and empty results are never counted. Do other work or wait for the completion notice. Calls that act, such as a click or a write, are never held for this.
- **An unchanged long command is not rerun.** A foreground command that ran for a minute or more is refused if run again with no edit or writing command in between. Start the call's description with `Rerun:` and a reason to run it anyway.
- **MCP failures are classified.** A failing MCP call is sorted as invalid arguments, a missing parameter, an unsupported tool, a permission, a transport failure, a timeout, a conflict, a wrong state or the tool's own error, and the worker gets one short line on the first of each kind. The same call is refused when it failed for a reason that an unchanged retry cannot fix.
- **Only read-only MCP calls are retried.** A call the tool declares read-only is retried a bounded number of times after a transport failure, a timeout or a conflict. Nothing else is retried automatically.
- **Repeated failures are held.** Three failures in a row with the same error hold that tool for that worker for 120 seconds, or until another call to the same server succeeds.
- **A timeout is reconciled before a repeat.** If a call that may change something times out, the identical call is refused once until a call to the same server has succeeded, so its effect can be checked first.
- **Nested delegation is off by default.** Only a unit with `delegate` gets a worker that may start others, within the "Nested worker depth" setting; nested workers must be Flowestra workers at or below the unit's tier.
- **Briefs to Flowestra workers need sections.** A brief must state TASK, SCOPE, ACCEPTANCE (or TARGETS or DELIVERABLE), CHECK and STOP WHEN, each on a line of its own, or the start is refused. One heading may name several sections, as in `ACCEPTANCE / CHECK:`. Other agent types are not checked.
- **The mod is generic.** It contains nothing specific to any project.

## Development

```
claude plugin test <folder>       # runs every *.test.ts
claude plugin validate <folder>   # reads the manifest and type-checks the module
```

The module is `hooks/register.tsx`; everything else under `hooks/` is pure and tested on its own: `policy.ts` (the policy text), `workflow.ts` (the workflow text and the `workflow` setting), `workers.ts` (the three worker types), `models.ts` (the worker model settings and their cascade), `board.ts` (the tool's parser), `state.ts` (the board's reducers and the gate), `journal.ts` (the journal's formats), `log.ts`, `view.tsx` and `flow.client.tsx` (the drawing), `gate.ts` (the gate's health and texts), `redact.ts` (masking and storing less), `prune.ts` (what `/journal` may delete and every text it prints), `journal-fs.ts` (the journal's file layer), `upkeep.ts` (`/journal`), `guard.ts` (the guarded-check helpers), `usage.ts` (the token figures), `report.ts` (the lengths of Flowestra's own prompt text), `nav.tsx` (the tab row), `tokens.tsx` (the Tokens tab).

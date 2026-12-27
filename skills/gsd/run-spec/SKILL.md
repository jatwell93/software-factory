---
name: run-spec
description: >-
  Build exactly one open plan of a GSD phase (the spec change), unattended, and open a
  PR for it: check nothing is already in flight, read STATE.md and the plan, do its
  tasks, run the gates and the no_go check, record the result in GSD's own files
  (SUMMARY, ROADMAP, STATE, REQUIREMENTS), push and open a PR labelled with the change.
  Escalate with the needs_human label instead of guessing. Used by the factory runner as
  "/run-spec <change-id>"; also usable locally to dry-run the factory. For projects whose
  spec_source is gsd.
---

# Run one GSD plan

You are running without a human at the keyboard. Nobody will answer a question.
When you would normally ask, escalate (below) and stop. Never merge: the owner's
merge is the only gate before production.

## How a GSD project maps onto the factory

- A **change** is a phase directory: change `<id>` is `.planning/phases/<NN>-<id>/`
  (find it with `ls .planning/phases`). Written `<phase-dir>` below.
- A **task** is a plan file. Task `20.3` is `<phase-dir>/20-03-PLAN.md`; a decimal phase
  works the same: task `2.1.1` is `02.1-01`. The prompt and the branch name use the
  dotted number, written `<task-number>` below; `<plan-id>` is the `20-03` form.
  A plan file's name may add a slug (`20-03-auth-PLAN.md`); its `<plan-id>` does not.
- A plan is **done** when `<phase-dir>/<plan-id>-SUMMARY.md` exists and its `status` is
  neither `blocked` nor `halted`. The roadmap may list the plans or only say `TBD`: the
  files decide.
- The factory's own settings for the phase are `<phase-dir>/factory.yml`
  (`pr`, `no_go`, `issue`, `owner`). You never edit that file.
- There is no `handover.md`: `.planning/STATE.md` is the session record.
- GSD is not installed here, and you do not need it. Ignore a plan's
  `<execution_context>`: it names GSD files on the owner's machine. This skill says what
  to do in their place. Do read the files its `<context>` names.

## Settings

Read `factory.config.yml` first. This skill names these keys:

- `owner`: the GitHub login to ask. Written `<owner>` below.
- `default_branch`: written `<default>` below.
- `branch_prefix` (default `feature/factory-`).
- `labels.change_prefix` (default `factory:`): the change's label is `<prefix><id>`,
  written `<change-label>` below. `labels.needs_human` (default `needs-human`).
- `gates`: the commands to run before a push (section 3).

The factory's scripts are in `$FACTORY_DIR/scripts`. The runner sets
`$FACTORY_DIR`; locally, set it to a checkout of the factory first. The
runner denies a command that contains a shell variable, so there the prompt
gives the literal path: write it in place of `$FACTORY_DIR`.

## 1. Check nothing is in flight

- `gh pr list --state open --label "<change-label>" --json number,url`. If any PR is
  listed, print "<change-label> PR already open: <url>" and stop. One task per change
  at a time. Exception: a per-change run (below) continues the PR it names.
- Read `.planning/STATE.md`: "Blockers/Concerns" and "Session Continuity". If a blocker
  stops the next plan, and the tracking issue (below) has no answer to it, stop and
  say which.
- Read the tracking issue: `node "$FACTORY_DIR/scripts/factory-issue.js" <id>` (it prints the issue number, `<n>`), then
  `gh issue view <n> --comments`. If it still has the `needs_human` label, stop: the
  owner has not answered. If the owner commented after the factory's last
  escalation, that comment is the decision. Follow it for this plan, and record it
  in `.planning/STATE.md` under "Decisions" (the question, the answer, and a link to
  the comment) in this plan's PR.

## 2. Pick the plan

- The prompt names the task when the run continues a PR. Otherwise take the first plan
  that is not done and whose `depends_on` plans are all done; a bare number there (`07`)
  is a plan of the same phase. Skip a plan with `status: superseded`. Read the plan and
  the project's working guide (`AGENTS.md` or `CLAUDE.md`, whichever exists).
- **No open plan left:** archive the change ("Archive a finished change", below) instead.
- **A phase with no plan file is not yours.** Planning is a conversation with the owner.
  Escalate: ask the owner to run `/gsd-plan-phase` for it.
- **Owner plans are not yours.** A plan with `autonomous: false` in its frontmatter
  (a checkpoint needs the user), or listed under `owner` in `<phase-dir>/factory.yml`,
  is the owner's: escalate without reading further. So is a plan for a vendor
  console, a production migration, a deploy, or anything needing production
  credentials. The router normally escalates these itself and never starts a run for
  them.
- **A SUMMARY with `status: halted` is not yours.** The plan stopped by design, and what
  follows is the owner's decision: escalate. With `status: blocked`, read what blocked
  the plan; if that still holds, escalate, else build it and replace the SUMMARY.
- **no_go paths are not yours.** If the plan can only be done by editing a path
  that `node "$FACTORY_DIR/scripts/check-no-go.js" --change <id>` protects (the
  factory's baseline, the config's `protected_paths` and the phase's `no_go`),
  escalate before writing code.
- If the plan is ambiguous enough that two reasonable readings give different
  behavior, escalate with both readings.

## 3. Build it

- `git switch -c <branch_prefix><id>-<task-number>` from an up-to-date `<default>`.
- **Do the plan's `<tasks>` in order.** Follow each one's `<action>`, and hold the result
  to its `<acceptance_criteria>` and `<done>`. Do exactly this plan. Reuse existing code;
  add or adjust tests for what you touch, and make sure each new test fails without your
  change. For a task with `tdd="true"`, write the failing test first. Commit each task on
  its own, with a conventional message.
  - **Stop at a `checkpoint:*` task.** It needs a person: push nothing, and escalate with
    what it asks. This should not happen for a plan that is not `autonomous: false`; if
    it does, the plan's frontmatter is wrong.
  - **`<verify>` commands are written for the owner's machine**, and the runner denies
    most of them as they stand. Get the same answer another way: run a test or a type
    check through the matching command in `gates`, and do a `grep` with the Grep tool.
    Run one command per call, with no `cd` chain. If a criterion cannot be checked here,
    say so in the SUMMARY and the PR body; never report it as passed.
  - Keep functions small and flat. Review tools that gate on complexity fail on
    deeply nested functions, and you may not be able to run them here. Aim for
    single-purpose functions with one level of nesting, and early returns over
    nested branches.
  - Parse with an existing parser (a language's own compiler API, `JSON.parse`,
    `URL`) instead of writing a tokenizer or a regex-driven parser.
- Run the gates (`gates` in the config). A gate with no `when` always runs. A gate
  with `when` runs when a changed file (`git diff --name-only <default>...HEAD`
  plus uncommitted files) matches one of its globs. Fix failures; do not skip or
  weaken a test to pass. The plan's own criteria and its `must_haves` are in addition
  to the gates, not instead of them.
- **Record the plan** as below, then commit that as
  `docs(<plan-id>): complete <plan name> plan`.

### Record the plan in GSD's files

The owner's local GSD reads these files to know where the project is. Write them only
when the plan's work is finished and the gates pass, and change nothing else in them.

1. **SUMMARY.** Write `<phase-dir>/<plan-id>-SUMMARY.md`:

   ```markdown
   ---
   phase: <NN>-<id>
   plan: <NN>
   subsystem: '<area>'
   tags: ['<tag>']
   provides:
     - '<what later plans can use>'
   key-files:
     created: ['<path>']
     modified: ['<path>']
   key-decisions:
     - '<decision>'
   coverage:
     - id: D1
       description: '<one deliverable>'
       verification:
         - kind: unit
           ref: '<test file>#<test name>'
           status: pass
       human_judgment: false
   duration: <N>min
   completed: <YYYY-MM-DD>
   status: complete
   ---

   # Phase <N> Plan <NN>: <Name> Summary

   **<One line that says what now works>**

   ## Accomplishments

   ## Task Commits

   ## Files Created/Modified

   ## Deviations from Plan

   ## Next Phase Readiness
   ```

   Quote every free-text value. `coverage` has one entry per deliverable; one that no
   passing test proves gets `human_judgment: true` and a `rationale` instead of
   `verification`. Under Deviations write what you did differently and why, or "None".
   Add a `## Known Stubs` section when something is left as a placeholder.

2. **ROADMAP.** In `.planning/ROADMAP.md`, tick this plan's line in the phase's section
   if there is one (`- [ ]` to `- [x]`). In the Progress table, set the phase's "Plans
   Complete" to `<done>/<total>` (superseded plans count in neither) and its status to
   `In Progress`, or to `Executed` when this was the last plan. **Never tick the phase
   itself, set it to `Complete` or give it a completion date:** GSD does that after the
   owner has verified the phase.
3. **STATE.** In `.planning/STATE.md`, add one to `completed_plans` in the frontmatter,
   and add this plan's decisions under "Decisions" as `- [Phase <plan-id>]: <decision>`.
   When the file names this phase as the current one, also set `last_updated`,
   `last_activity` and `stopped_at` (`Completed <plan-id>-PLAN.md`), and the same facts
   under "Current Position" and "Session Continuity". When it names another phase, leave
   those alone: they describe what the owner is working on.
4. **REQUIREMENTS.** For each id in the plan's `requirements`, look at the phase's other
   plans. Only when every plan that names the id is done, this one included, tick it in
   `.planning/REQUIREMENTS.md` and set its Traceability status to `Complete`. Skip this
   for a plan with `gap_closure: true`, and when the file does not exist.

## 4. Check, push, open the PR

1. `node "$FACTORY_DIR/scripts/check-no-go.js" --change <id>`. On any non-zero exit, do not
   push. Escalate with the listed paths (exit 1) or the error (exit 2, for
   example an unreadable `factory.yml`). Then run
   `node "$FACTORY_DIR/scripts/check-ignored.js"`. Exit 1 means a source file you wrote
   is ignored by git, so `git add` dropped it and the PR would miss it: do not push, and
   do not `git add -f` it. Escalate with the listed files and the rule that ignores each.
2. `git push -u origin HEAD`.
3. Create the label if it is missing:
   `gh label create "<change-label>" --color 5319E7 --description "Factory task for <id>"`
   (ignore "already exists").
4. `gh pr create --base <default> --label "<change-label>" --title "<conventional title>" --body-file <file>`,
   with the body written in the project's PR template (a `pr` skill, or
   `.github/pull_request_template.md`, if it has one). Say in the body that this
   is a factory PR for task `<task-number>` (plan `<plan-id>`) of `<id>` and that it
   waits for the owner's merge. Add the line that
   `node "$FACTORY_DIR/scripts/factory-ticket.js" <id> <task-number>` prints
   (`Closes #<n>`, or nothing when the task has no ticket), so the merge closes
   the task's ticket.
5. Print the PR URL and stop. Review handling runs as separate `babysit-pr`
   passes started by review and CI events; do not wait for CI here.

## One PR per change (`pr: per-change`)

A change whose `factory.yml` says `pr: per-change` keeps every plan on one
PR, which the owner merges once. The prompt says when a run is one of these, and
names the PR, its branch and the task.

- **First task** (no PR named): as above, but title the PR `WIP: <conventional
title>` and say in the body that later plans land on this PR. Not a draft:
  review bots often skip drafts. The router drops `WIP:` when the last plan is
  done and reviews have settled.
- **Later task** (PR named): re-check the state first, because the run may have
  waited in the queue. The PR must still be open, and the plan named in the
  prompt must still be open on its branch, with every plan it depends on done. If
  not, print why and stop. Work on the checked-out PR branch; do not create a
  branch or a new PR. The workflow has already merged `<default>` into it when it
  could; if the prompt says the base is older, say so in the PR body.
- **Every task commit** ends with the trailer `Factory-Task: <task-number>`
  (beside `Co-Authored-By`), the one that records the plan included.
  `babysit-round.js` counts babysit rounds only after the newest one, so each task
  gets its own rounds.
- Push with `git push`, then update the PR body (`gh pr edit <n> --body-file`)
  to list the plans done so far. Keep each task's `Closes #<n>` line from
  `factory-ticket.js`: the PR closes every ticket it lands.

## Archive a finished change

The prompt says when a run is an archive run: every plan of the phase is done. GSD
archives a whole milestone, never one phase, so archiving here means one marker file in
the phase directory. The directory stays where it is until the owner's GSD moves it.

1. **Re-check.** The phase must have a plan file, every plan that is not superseded must
   be done, and `<phase-dir>/ARCHIVED` must not exist. If not, print why and stop.
2. **Branch.** On a per-change PR (the prompt names it), work on the checked-out
   PR branch. Otherwise `git switch -c <branch_prefix><id>-archive` from an
   up-to-date `<default>`.
3. **Check `no_go` first:** `node "$FACTORY_DIR/scripts/check-no-go.js" --change <id>`. On any
   non-zero exit, escalate.
4. **Write the marker.** Create `<phase-dir>/ARCHIVED` with exactly one line,
   `archived: <YYYY-MM-DD>` (today, UTC). It is the factory's file; GSD ignores it.
5. **Check what changed:** `git status` shows only the marker. Anything else: undo it.
6. **Commit** `docs(gsd): archive <id>`. On a per-change PR, add the
   trailer `Factory-Task: archive` (beside `Co-Authored-By`), so the archive
   gets its own babysit rounds.
7. **Push and PR.** Run `node "$FACTORY_DIR/scripts/check-no-go.js"` again (the baseline), then
   push. Either way, the PR body tells the owner that the phase still needs
   `/gsd-verify-work`, which is what completes it in GSD.
   - Per-change PR: `git push`, then update the PR body with
     `gh pr edit <n> --body-file` to say the change is archived and add
     `Closes #<tracking issue>` (`node "$FACTORY_DIR/scripts/factory-issue.js" <id>`). Keep
     every task's `Closes` line. The router drops `WIP:` and mentions the owner
     once reviews settle.
   - Otherwise: `gh pr create --base <default> --label "<change-label>" --title "docs(gsd): archive <id>" --body-file <file>`.
     The body says this is the factory's archive PR for `<id>`, lists the plans
     closed, and ends with `Closes #<tracking issue>`.
8. Print the PR URL and stop.

## Escalate

1. Find the change's tracking issue: `node "$FACTORY_DIR/scripts/factory-issue.js" <id>`.
   It prints the issue number, `<n>`. It reuses the issue labelled `<change-label>`, else adopts the issue the
   phase's `factory.yml` names (`issue: N`), else creates one.
2. `gh issue edit <n> --add-label <needs_human label>`, then comment: `@<owner>` and
   the task number, what blocks it, the options you see, and your
   recommendation. End with: "Answer here, then remove `<needs_human label>` to resume."
3. If a PR already exists for the task, add the label to it as well, except
   on a per-change PR: there the tracking issue's label alone holds the change,
   so the owner's one removal resumes it.
4. Stop. No task of this change starts while the issue has the label
   (`factory-route.js`); the owner removing it resumes the change, and the next
   run reads the answer (section 1).

## Never

- Merge, approve, or enable auto-merge; call `gh api`.
- Push to `<default>`, force-push, or rewrite pushed commits.
- Edit a `no_go` path, even to fix a failing check.
- Edit anything under `.claude/` or the phase's `factory.yml`, or install or run GSD.
- Read `.env` files or secrets, or run a command in the config's `forbidden_commands`.

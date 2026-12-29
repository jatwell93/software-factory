<!-- software-factory:begin -->

### Factory (unattended runs)

Written by `software-factory init`; rerun it to refresh this block (edits between the markers are replaced).

Changes are built by [jatwell93/software-factory](https://github.com/jatwell93/software-factory): its workflows, scripts and skills. This repo calls it through thin workflows in `.github/workflows/` pinned to one commit, and tells it about this repo in `factory.config.yml` (gates, protected paths, review bots, CI workflows, spend cap).

- **New change:** `node "$FACTORY_DIR/scripts/factory-new-change.js" <id> --title "<title>"` creates it with an id the factory can run and refuses a bad, taken or archived id.
- **Start a change:** plan it with `/to-tickets <id>`, then merge the plan PR. The factory builds one task per run, opens a PR, babysits it and archives the change. You merge.
- **PAUL has no `/to-tickets`:** whoever opens the plan PR (the commit of `.paul/ROADMAP.md` and the phase's plans) labels it `factory:<id>` and `factory-ready` (`<id>` is the phase name without its number: phase `05-security-alerts` is `security-alerts`). Create the change label first (`gh label create factory:<id> --force`), then `gh pr create --label factory:<id> --label factory-ready`. The person who merges checks both labels first: a plan PR without them starts nothing, and the change then starts only from `gh workflow run Factory -f change_id=<id>`.
- **GSD has no `/to-tickets` either:** plan the phase with `/gsd-plan-phase <N>`, then open the plan PR (the commit of `.planning/`) with the same two labels, by the same rule: phase `20-health-version` is `health-version`. Its settings go in `factory.yml` in the phase directory (`pr: per-change` keeps the whole phase on one PR). Do not run `/gsd-execute-phase` on a phase the factory is building, and pull the default branch before local GSD work. After the factory archives a phase, the owner runs `/gsd-verify-work <N>` to complete it in GSD.
- **Change id:** lowercase letters, digits and hyphens, at most 42 characters: every PR and tracking issue carries the label `factory:<id>` and GitHub caps a label at 50.
- **Protected paths:** the factory never edits its fixed baseline (workflows, `.claude/**`, `.githooks/**`, `AGENTS.md`, `CLAUDE.md`, `factory.config.yml`), `protected_paths` in `factory.config.yml`, or a change's own `no_go` list. A task that needs one is an owner task: write it `- [ ] 2.3 (owner) ...`.
- **Upgrade the pin:** change the 40-character commit in each caller workflow (`uses: ...@<sha>` and `factory_ref:`) in one PR.
- **Your own pull requests:** in a local session, run `babysit-pr <n>` right after `gh pr create`, without being asked. It waits for CI and the review bots, answers their comments, and ends with `ready` or `safe` (or what is still open), so the owner never says when comments have landed. You do not merge.
- **Run the factory's scripts yourself** (`pr-feedback.js`, `cleanup-merged.js`, `check-no-go.js`): set `FACTORY_DIR` to a checkout of that repo and call `node "$FACTORY_DIR/scripts/<name>.js"` (in PowerShell, `$env:FACTORY_DIR`). The five skills in `.claude/skills/` are copies of the factory's; edit them there, not here.

<!-- software-factory:end -->

// Runs the change-id check's workflow step for real, with a stubbed `gh`, because
// its --jq filter decides which of a PR's paths the check judges.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const YAML = require('yaml');

const { tempRoot } = require('./helpers.js');

const WORKFLOW = YAML.parse(
  fs.readFileSync(
    path.join(__dirname, '..', '.github', 'workflows', 'check-change-ids.yml'),
    'utf8',
  ),
);
const STEP = WORKFLOW.jobs['change-ids'].steps.find((s) => (s.name || '').startsWith('Check the'));
const SCRIPT = path.join(__dirname, '..', 'scripts', 'check-change-ids.js').replace(/\\/g, '/');

const hasTools = ['bash', 'jq'].every((t) => spawnSync(t, ['--version']).status === 0);
const skip = hasTools ? false : 'bash and jq are needed';

// The file list call runs the step's own filter through jq; a status post prints its state.
const GH_STUB = `
gh() {
  case "$2" in
    */files) jq -r "\${@: -1}" files.json ;;
    */statuses/*) echo "posted $4" ;;
  esac
}
`;

/** Run the step over a PR whose file list is `files`; returns the posted state. */
function judge(files) {
  const root = tempRoot();
  const shim = path.join(root, '.software-factory', 'scripts');
  fs.mkdirSync(shim, { recursive: true });
  fs.writeFileSync(
    path.join(shim, 'check-change-ids.js'),
    `process.exitCode = require('${SCRIPT}').main(process.argv.slice(2));\n`,
  );
  fs.writeFileSync(path.join(root, 'files.json'), JSON.stringify(files));
  const r = spawnSync('bash', ['-eo', 'pipefail', '-c', GH_STUB + STEP.run], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      RUNNER_TEMP: '.',
      REPO: 'octo/repo',
      PR_NUMBER: '1',
      HEAD_SHA: 'abc',
      GITHUB_EVENT_NAME: 'pull_request_target',
    },
  });
  const state = /posted state=(\w+)/.exec(r.stdout);
  assert.ok(state, r.stdout + r.stderr);
  return state[1];
}

const LONG = `openspec/changes/${'x'.repeat(43)}/tasks.md`;
const ARCHIVED = 'openspec/changes/archive/2026-01-01-x/tasks.md';

test('a bad id the PR adds, edits or renames to fails', { skip }, () => {
  for (const status of ['added', 'modified', 'renamed']) {
    assert.equal(judge([{ filename: LONG, status }]), 'failure', status);
  }
});

test('a bad id the PR only deletes or moves away passes', { skip }, () => {
  assert.equal(judge([{ filename: LONG, status: 'removed' }]), 'success');
  assert.equal(
    judge([{ filename: ARCHIVED, previous_filename: LONG, status: 'renamed' }]),
    'success',
  );
});

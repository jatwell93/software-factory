// Runs the run job's "Remove the job token from git" step for real, on the git config
// actions/checkout writes: left there, the token makes every push github-actions[bot]'s.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const YAML = require('yaml');

const WORKFLOW = YAML.parse(
  fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'factory.yml'), 'utf8'),
);
const STEP = WORKFLOW.jobs.run.steps.find((s) => /Remove the job token/.test(s.name || ''));
const KEY = 'http.https://github.com/.extraheader';
const HEADER = 'AUTHORIZATION: basic job-token';
const hasBash = spawnSync('bash', ['--version']).status === 0;
const skip = hasBash ? false : 'bash is not available';
const slashes = (p) => p.split(path.sep).join('/');

function checkout() {
  const temp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'push-token-')));
  const repo = path.join(temp, 'work');
  // No system or user config, so a developer's own git settings cannot decide the test.
  const env = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(temp, 'none'),
    RUNNER_TEMP: slashes(temp),
    GITHUB_SERVER_URL: 'https://github.com',
  };
  spawnSync('git', ['init', '-q', repo], { env });
  const git = (...args) => spawnSync('git', args, { cwd: repo, encoding: 'utf8', env });
  const step = () =>
    spawnSync('bash', ['-eo', 'pipefail', '-c', STEP.run], { cwd: repo, encoding: 'utf8', env });
  return { temp, repo, git, step, token: () => git('config', '--get-all', KEY).stdout.trim() };
}

/** What actions/checkout v6 and later write: the header in a file the repo includes by its gitdir. */
function includeIf(t, name) {
  const file = slashes(path.join(t.temp, name));
  t.git('config', '--file', file, KEY, HEADER);
  t.git('config', '--local', `includeIf.gitdir:${slashes(t.repo)}/.git.path`, file);
}

test('the token checkout v7 keeps behind includeIf.gitdir is gone after the step', { skip }, () => {
  const t = checkout();
  includeIf(t, 'git-credentials-0a1b.config');
  assert.equal(t.token(), HEADER, 'git would send it before the step');
  const { status, stdout } = t.step();
  assert.equal(status, 0, stdout);
  assert.equal(t.token(), '');
});

test('the token older checkouts keep in .git/config is gone too', { skip }, () => {
  const t = checkout();
  t.git('config', '--local', KEY, HEADER);
  assert.equal(t.step().status, 0);
  assert.equal(t.token(), '');
});

test('a checkout with no stored token passes', { skip }, () => {
  assert.equal(checkout().step().status, 0);
});

test(
  'a token stored somewhere new fails the step instead of pushing as the wrong actor',
  { skip },
  () => {
    const t = checkout();
    includeIf(t, 'new-name.config');
    const { status, stdout } = t.step();
    assert.equal(status, 1);
    assert.match(stdout, /::error::git still holds the job token/);
    assert.doesNotMatch(stdout, /job-token/, 'the token is not printed');
  },
);

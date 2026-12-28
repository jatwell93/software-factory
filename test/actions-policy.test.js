const test = require('node:test');
const assert = require('node:assert/strict');

const { judge, policyFinding, templateWorkflows } = require('../lib/actions-policy.js');

const GUARDS = ['no-go-guard.yml', 'check-change-ids.yml'];
const policy = (include, events, over = {}) => ({
  id: 1,
  name: 'factory',
  enforcement: 'active',
  conditions: { workflow_path: { include, exclude: [] } },
  rules: [{ type: 'restrict_action_events', parameters: { allowed_events: events } }],
  ...over,
});
const paths = (...names) => names.map((n) => `.github/workflows/${n}`);
const ALLOWED = policy(paths(...GUARDS), ['pull_request_target', 'workflow_dispatch']);

/** A gh for one repository: its visibility and its policies, listed without their rules. */
const ghFor = (visibility, policies) => (args) => {
  if (args.includes('visibility')) return visibility;
  const id = args[1].match(/policies\/(\d+)$/);
  if (id) return JSON.stringify(policies.find((p) => p.id === Number(id[1])));
  return JSON.stringify({
    policies: policies.map(({ id: n, name, enforcement }) => ({ id: n, name, enforcement })),
  });
};
const finding = (visibility, policies, workflows = templateWorkflows(GUARDS)) =>
  policyFinding('octo/app', workflows, ghFor(visibility, policies));

test('the templates give the events the policy must allow', () => {
  assert.deepEqual(templateWorkflows(['no-go-guard.yml'])[0].events, [
    'pull_request_target',
    'workflow_dispatch',
  ]);
});

test('a policy that names the files and their events is ok', () => {
  assert.equal(finding('PUBLIC', [ALLOWED]).status, 'ok');
});

test('a disabled policy allows nothing: the state this check was written for', () => {
  const result = finding('PUBLIC', [{ ...ALLOWED, enforcement: 'disabled' }]);
  assert.equal(result.status, 'fail');
  assert.match(result.detail, /no Actions policy allows it/);
});

test('a private repository needs no policy, but one can still block it', () => {
  assert.equal(finding('PRIVATE', []).status, 'ok');
  assert.equal(finding('PRIVATE', [policy(['~ALL'], ['push'])]).status, 'fail');
});

test('a policy on every workflow fails for each event it leaves out, and names them', () => {
  const ci = { name: 'ci.yml', events: ['push', 'pull_request'] };
  const wide = policy(['~ALL'], ['pull_request_target', 'issue_comment', 'push'], { name: 'ocr' });
  const result = finding('PUBLIC', [wide], [ci]);
  assert.equal(result.status, 'fail');
  assert.match(result.detail, /ci\.yml on pull_request \(policy "ocr"\)/);
});

test('a pull_request_target file no policy names is ok, with a note, once a policy allows the event', () => {
  const workflows = templateWorkflows([...GUARDS, 'ocr-review.yml']);
  const result = finding('PUBLIC', [ALLOWED], workflows);
  assert.equal(result.status, 'ok');
  assert.match(result.detail, /None names ocr-review\.yml/);
  assert.match(result.detail, /keep that policy/);
});

test('it is a warning when the only policies are about other events', () => {
  const other = policy(['.github/workflows/ci.yml'], ['push']);
  const result = finding('PUBLIC', [other]);
  assert.equal(result.status, 'warn');
  assert.match(result.detail, /no-go-guard\.yml, check-change-ids\.yml may not start/);
  assert.match(result.fix, /workflow_dispatch/);
});

test('an excluded file is not covered, and a reusable workflow has no event to block', () => {
  const excluded = policy(['~ALL'], ['pull_request_target', 'workflow_dispatch'], {
    conditions: { workflow_path: { include: ['~ALL'], exclude: paths('no-go-guard.yml') } },
  });
  assert.deepEqual(judge([excluded], templateWorkflows(GUARDS)).uncovered, ['no-go-guard.yml']);
  const reusable = [{ name: 'lib.yml', events: ['workflow_call'] }];
  assert.deepEqual(judge([policy(['~ALL'], ['push'])], reusable).blocked, []);
});

test('when GitHub cannot be asked it is a skip', () => {
  const result = policyFinding('octo/app', templateWorkflows(GUARDS), () => {
    throw new Error('HTTP 403');
  });
  assert.equal(result.status, 'skip');
});

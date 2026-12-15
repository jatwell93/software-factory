// Static checks on the reusable workflows and the caller templates. They cannot
// run a workflow, so they pin the properties that keep the factory safe and the
// callers wired to what they call.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const YAML = require('yaml');

const { loadConfig } = require('../lib/config.js');
const { CALLERS, FACTORY_REF, renderCaller } = require('../lib/callers.js');
const { tempRoot } = require('./helpers.js');

const WORKFLOWS = path.join(__dirname, '..', '.github', 'workflows');
const REF = 'a'.repeat(40);
// The runner has its own tests (factory-workflow.test.js): it checks out the PR
// branch and takes a secret, which the checks below forbid for the small workflows.
// The OCR review takes provider keys and runs a pinned third-party action that does its
// own checkout of the trusted base: its own tests (below) pin both.
const REUSABLE = CALLERS.filter((name) => name !== 'factory.yml' && name !== 'ocr-review.yml');
const ciConfig = (...names) =>
  loadConfig(
    tempRoot(
      {},
      { extraConfig: ['ci_workflows:', ...names.map((n) => `  - ${JSON.stringify(n)}`)] },
    ),
  );
const config = ciConfig('Workers Test', 'Frontend Test & Coverage', "It's (real)");

const readReusable = (name) =>
  YAML.parse(fs.readFileSync(path.join(WORKFLOWS, name), 'utf8').replace(/\r\n/g, '\n'));
const caller = (name) => YAML.parse(renderCaller(name, { factoryRef: REF, config }));
const steps = (workflow) => Object.values(workflow.jobs).flatMap((job) => job.steps || []);

test('every caller template has a reusable workflow of the same name', () => {
  for (const name of CALLERS) {
    assert.ok(fs.existsSync(path.join(WORKFLOWS, name)), name);
    assert.deepEqual(
      Object.keys(readReusable(name).on),
      ['workflow_call'],
      `${name} only callable`,
    );
  }
});

test('a caller uses its reusable workflow at the pin and passes what it asks for', () => {
  for (const name of CALLERS) {
    const [job] = Object.values(caller(name).jobs);
    assert.equal(job.uses, `jatwell93/software-factory/.github/workflows/${name}@${REF}`);
    const inputs = readReusable(name).on.workflow_call.inputs || {};
    const given = Object.keys(job.with || {});
    for (const key of given) assert.ok(key in inputs, `${name}: ${key} is a declared input`);
    for (const [key, spec] of Object.entries(inputs)) {
      if (spec.required) assert.ok(given.includes(key), `${name}: required ${key} is passed`);
    }
    if ('factory_ref' in inputs) assert.equal(job.with.factory_ref, REF);
  }
});

test('a caller grants at least the permissions its reusable workflow declares', () => {
  const rank = { none: 0, read: 1, write: 2 };
  for (const name of CALLERS) {
    const granted = caller(name).permissions;
    const workflow = readReusable(name);
    const asked = [workflow.permissions, ...Object.values(workflow.jobs).map((j) => j.permissions)];
    for (const permissions of asked.filter(Boolean)) {
      for (const [scope, level] of Object.entries(permissions)) {
        assert.ok(rank[granted[scope]] >= rank[level], `${name}: ${scope}: ${level}`);
      }
    }
  }
});

test('no workflow uses a secret but the job token', () => {
  for (const name of REUSABLE) {
    const text = fs.readFileSync(path.join(WORKFLOWS, name), 'utf8');
    const used = [...new Set([...text.matchAll(/secrets\.([A-Za-z0-9_]+)/g)].map((m) => m[1]))];
    assert.deepEqual(used, ['GITHUB_TOKEN'], name);
  }
});

test('no run script has a ${{ }} expression: event data goes through env', () => {
  for (const name of REUSABLE) {
    for (const step of steps(readReusable(name))) {
      if (step.run) assert.doesNotMatch(step.run, /\$\{\{/, `${name}: ${step.name}`);
    }
  }
});

test('every checkout takes the default branch or the factory at its pin, never the PR head', () => {
  for (const name of REUSABLE) {
    const checkouts = steps(readReusable(name)).filter((s) => /^actions\/checkout@/.test(s.uses));
    // The relay checks nothing out at all (its own test pins that).
    if (name !== 'factory-ci-relay.yml') assert.ok(checkouts.length >= 1, name);
    for (const step of checkouts) {
      const ref = step.with.ref;
      const own = ref === '${{ github.event.repository.default_branch }}';
      const factory = step.with.repository === 'jatwell93/software-factory';
      assert.ok(own || factory, `${name}: ${step.name}`);
      if (factory) {
        assert.equal(ref, '${{ inputs.factory_ref }}', `${name}: pinned`);
        assert.equal(step.with.path, '.software-factory');
      }
      assert.equal(step.with['persist-credentials'], false, `${name}: ${step.name}`);
      assert.doesNotMatch(JSON.stringify(step), /head_ref|head\.sha|head\.ref/, name);
    }
  }
});

test('a workflow that runs factory scripts checks out the project first, then the factory', () => {
  for (const name of [
    'no-go-guard.yml',
    'factory-digest.yml',
    'check-change-ids.yml',
    'reviews-settled.yml',
  ]) {
    const uses = steps(readReusable(name)).filter((s) => /^actions\/checkout@/.test(s.uses));
    assert.equal(uses[0].with.repository, undefined, `${name}: the project first`);
    assert.equal(uses[1].with.repository, 'jatwell93/software-factory', name);
    const install = steps(readReusable(name)).find((s) => /npm ci/.test(s.run || ''));
    assert.match(install.run, /--omit=dev --prefix \.software-factory/, name);
    for (const step of steps(readReusable(name))) {
      for (const m of (step.run || '').matchAll(/node (\S+)/g)) {
        assert.match(m[1], /^\.software-factory\/scripts\//, `${name}: ${m[1]}`);
      }
    }
  }
});

test('the guard runs only for PR events or from the default branch, and posts the fixed status', () => {
  const guard = readReusable('no-go-guard.yml');
  const job = guard.jobs.guard;
  assert.match(job.if, /github\.event_name == 'pull_request_target'/);
  assert.match(job.if, /refs\/heads\/\{0\}', github\.event\.repository\.default_branch/);
  const text = fs.readFileSync(path.join(WORKFLOWS, 'no-go-guard.yml'), 'utf8');
  assert.match(text, /context=factory\/no-go-guard/);
  assert.match(text, /--change all --files/);
  assert.deepEqual(guard.permissions, {
    contents: 'read',
    'pull-requests': 'read',
    statuses: 'write',
  });
});

test('the guard and change-id callers trigger on pull_request_target, never pull_request', () => {
  for (const name of ['no-go-guard.yml', 'check-change-ids.yml']) {
    const on = caller(name).on;
    assert.ok('pull_request_target' in on, name);
    assert.ok(!('pull_request' in on), name);
  }
});

test("the relay dispatches the factory and guard workflows the caller names, defaulting to init's", () => {
  const relay = readReusable('factory-ci-relay.yml');
  const { inputs } = relay.on.workflow_call;
  assert.equal(inputs.factory_workflow.default, 'factory.yml');
  assert.equal(inputs.guard_workflow.default, 'no-go-guard.yml');
  const env = relay.jobs.relay.env;
  assert.equal(env.FACTORY_WORKFLOW, '${{ inputs.factory_workflow }}');
  assert.equal(env.GUARD_WORKFLOW, '${{ inputs.guard_workflow }}');
  const text = fs.readFileSync(path.join(WORKFLOWS, 'factory-ci-relay.yml'), 'utf8');
  assert.match(text, /--ref "\$DEFAULT_BRANCH"/);
  assert.doesNotMatch(text, /--ref main|actions\/checkout/);
  // Without --ref, gh asks GraphQL for the default branch, which a private repo refuses a
  // token that lacks contents: read: every dispatch must name the ref.
  const dispatches = text.split('\n').filter((line) => line.trim().startsWith('gh workflow run'));
  assert.equal(dispatches.length, 2);
  for (const line of dispatches) assert.match(line, /--ref "\$DEFAULT_BRANCH"/, line);
});

test('the relay caller watches exactly the config ci_workflows, quoting each name', () => {
  assert.deepEqual(caller('factory-ci-relay.yml').on.workflow_run.workflows, [
    'Workers Test',
    'Frontend Test & Coverage',
    "It's (real)",
  ]);
  assert.deepEqual(caller('factory-ci-relay.yml').on.workflow_run.types, ['completed']);
});

test('the relay caller needs at least one CI workflow and no line break in a name', () => {
  assert.throws(
    () =>
      renderCaller('factory-ci-relay.yml', {
        factoryRef: REF,
        config: { ...config, ci_workflows: [] },
      }),
    /ci_workflows is empty/,
  );
  const odd = { ...config, ci_workflows: ['a\nb'] };
  assert.throws(
    () => renderCaller('factory-ci-relay.yml', { factoryRef: REF, config: odd }),
    /line break/,
  );
});

test('the digest reads Node settings from the config before it sets up Node', () => {
  const digest = readReusable('factory-digest.yml');
  const all = steps(digest);
  const read = all.findIndex((s) => s.id === 'env');
  const setup = all.findIndex((s) => /setup-node/.test(s.uses || ''));
  assert.ok(read !== -1 && read < setup);
  assert.equal(all[setup].with['node-version'], '${{ steps.env.outputs.node_version }}');
});

test('a pin must be a commit SHA or a v* tag, never a branch', () => {
  for (const ref of [REF, 'v1', 'v1.2.3', 'v2.0.0-rc.1']) {
    assert.ok(FACTORY_REF.test(ref), ref);
  }
  for (const ref of ['main', 'feature/x', 'a'.repeat(39), 'A'.repeat(40), 'v', 'v1 x', '']) {
    assert.ok(!FACTORY_REF.test(ref), ref);
    assert.throws(
      () => renderCaller('no-go-guard.yml', { factoryRef: ref, config }),
      /SHA or a v\* tag/,
    );
  }
});

test('an unknown caller name is refused, and no placeholder is left in a rendered caller', () => {
  assert.throws(() => renderCaller('nope.yml', { factoryRef: REF, config }), /no caller/);
  for (const name of CALLERS) {
    assert.doesNotMatch(renderCaller(name, { factoryRef: REF, config }), /__[A-Z_]+__/, name);
  }
});

test('each reusable workflow declares exactly the permissions it needs', () => {
  const expected = {
    'no-go-guard.yml': { contents: 'read', 'pull-requests': 'read', statuses: 'write' },
    'factory-ci-relay.yml': { actions: 'write', 'pull-requests': 'read', statuses: 'read' },
    'factory-digest.yml': {
      contents: 'read',
      issues: 'write',
      'pull-requests': 'read',
      actions: 'read',
      checks: 'read',
      statuses: 'read',
    },
    'check-change-ids.yml': { contents: 'read', 'pull-requests': 'read', statuses: 'write' },
    'reviews-settled.yml': {
      contents: 'read',
      'pull-requests': 'read',
      actions: 'write',
      checks: 'read',
      statuses: 'write',
    },
    'factory.yml': {
      contents: 'write',
      'pull-requests': 'write',
      issues: 'write',
      'id-token': 'write',
      actions: 'read',
      checks: 'read',
      statuses: 'read',
    },
    'ocr-review.yml': { contents: 'read', 'pull-requests': 'write' },
  };
  assert.deepEqual(Object.keys(expected).sort(), [...CALLERS].sort());
  for (const [name, permissions] of Object.entries(expected)) {
    assert.deepEqual(readReusable(name).permissions, permissions, name);
  }
});

test('a workflow that runs factory scripts requires the pin, so it cannot run an unpinned copy', () => {
  for (const name of [
    'no-go-guard.yml',
    'factory-digest.yml',
    'check-change-ids.yml',
    'factory.yml',
    'reviews-settled.yml',
  ]) {
    const input = readReusable(name).on.workflow_call.inputs.factory_ref;
    assert.equal(input.required, true, name);
    assert.equal(input.type, 'string', name);
  }
});

test('a pull_request_target workflow reports its result as a commit status on the PR head', () => {
  // A pull_request_target job's own check run attaches to the base commit, where
  // a required check is never looked up, so the PR would wait forever.
  for (const [name, context] of [
    ['no-go-guard.yml', 'factory/no-go-guard'],
    ['check-change-ids.yml', 'factory/change-ids'],
  ]) {
    const text = fs.readFileSync(path.join(WORKFLOWS, name), 'utf8');
    assert.ok(text.includes('repos/$REPO/statuses/$HEAD_SHA" -f state=success'), name);
    // Success and failure must post the same context, or a required one never clears.
    const posted = text.split('\n').filter((l) => l.includes('-f context='));
    assert.ok(posted.length >= 2, name);
    for (const line of posted) assert.ok(line.includes(`context=${context} `), `${name}: ${line}`);
    assert.match(text, /-f state=failure/, name);
    assert.equal(
      readReusable(name).jobs[Object.keys(readReusable(name).jobs)[0]].env.HEAD_SHA,
      '${{ github.event.pull_request.head.sha }}',
      name,
    );
    assert.equal(readReusable(name).permissions.statuses, 'write', name);
  }
});

test('the reviews-settled caller triggers on PR and review events and a schedule, and posts nothing itself', () => {
  const on = caller('reviews-settled.yml').on;
  assert.deepEqual(Object.keys(on).sort(), [
    'pull_request',
    'pull_request_review',
    'pull_request_review_comment',
    'schedule',
    'workflow_dispatch',
  ]);
  assert.ok(!('pull_request_target' in on), 'it never needs a write token for PR code');
  const text = fs.readFileSync(path.join(WORKFLOWS, 'reviews-settled.yml'), 'utf8');
  assert.match(text, /factory-reviews-settled\.js \$\{PR_NUMBER:\+"\$PR_NUMBER"\}/);
  assert.equal(
    readReusable('reviews-settled.yml').jobs.settle.env.PR_NUMBER,
    '${{ github.event.pull_request.number || inputs.pr }}',
  );
});

test('reviews-settled ends green on the install PR: every step that needs the config waits for the check that it exists', () => {
  // The caller runs from the PR's own file, before the default branch has factory.config.yml.
  const steps = readReusable('reviews-settled.yml').jobs.settle.steps;
  const names = steps.map((s) => s.name);
  const check = names.indexOf('Is the factory installed on the default branch?');
  assert.ok(check > 0, 'the check comes after the default-branch checkout');
  assert.equal(steps[check].id, 'installed');
  assert.match(steps[check].run, /\[ -f factory\.config\.yml \]/);
  for (const step of steps.slice(check + 1)) {
    assert.equal(step.if, "steps.installed.outputs.present == 'true'", step.name);
  }
});

// ---- OCR review: an independent reviewer that needs no review-bot subscription ----

const OCR = readReusable('ocr-review.yml');
const ocrSteps = steps(OCR);
const OCR_ACTION = /^alibaba\/open-code-review@[0-9a-f]{40}$/;
const primaryStep = ocrSteps.find((s) => s.id === 'primary');
const fallbackStep = ocrSteps.find((s) => /fallback provider/.test(s.name));

test('ocr-review pins every third-party action to a commit SHA and the CLI to a version', () => {
  const reviews = ocrSteps.filter((s) => /^alibaba\//.test(s.uses || ''));
  assert.equal(reviews.length, 2, 'a primary and a fallback step');
  for (const step of ocrSteps.filter((s) => s.uses)) {
    assert.match(step.uses, /@[0-9a-f]{40}$/, `${step.name}: a SHA, not a tag or branch`);
  }
  for (const step of reviews) {
    assert.match(step.uses, OCR_ACTION, step.name);
    assert.match(step.with.ocr_version, /^\d+\.\d+\.\d+$/, `${step.name}: a pinned CLI`);
  }
});

test('ocr-review never checks out or runs the PR, and uses only its own secrets', () => {
  assert.ok(!ocrSteps.some((s) => /^actions\/checkout@/.test(s.uses || '')));
  assert.ok(!ocrSteps.some((s) => s.run), 'no shell step');
  const text = fs.readFileSync(path.join(WORKFLOWS, 'ocr-review.yml'), 'utf8');
  const used = [...new Set([...text.matchAll(/secrets\.([A-Za-z0-9_]+)/g)].map((m) => m[1]))];
  assert.deepEqual(used.sort(), [
    'OCR_FALLBACK_LLM_AUTH_TOKEN',
    'OCR_FALLBACK_LLM_URL',
    'OCR_LLM_AUTH_TOKEN',
    'OCR_LLM_URL',
  ]);
  assert.doesNotMatch(text, /head\.ref|head_ref|\brule:/, 'no PR-sourced rules file or ref');
});

test('ocr-review: the primary may fail, the fallback runs then, and OCR_PROVIDER switches', () => {
  assert.equal(primaryStep['continue-on-error'], true);
  assert.equal(primaryStep.if, "vars.OCR_PROVIDER != 'fallback'");
  assert.equal(
    fallbackStep.if,
    "vars.OCR_PROVIDER == 'fallback' || steps.primary.outcome == 'failure'",
  );
  assert.equal(fallbackStep['continue-on-error'], undefined, 'a failed fallback fails the job');
  assert.equal(primaryStep.with.llm_url, '${{ secrets.OCR_LLM_URL }}');
  assert.equal(primaryStep.with.llm_auth_token, '${{ secrets.OCR_LLM_AUTH_TOKEN }}');
  assert.equal(fallbackStep.with.llm_url, '${{ secrets.OCR_FALLBACK_LLM_URL }}');
  assert.equal(fallbackStep.with.llm_auth_token, '${{ secrets.OCR_FALLBACK_LLM_AUTH_TOKEN }}');
  assert.equal(primaryStep.with.llm_model, '${{ vars.OCR_LLM_MODEL }}');
  assert.equal(fallbackStep.with.llm_model, '${{ vars.OCR_FALLBACK_LLM_MODEL }}');
});

test('ocr-review reviews on PR events, or on a trigger comment from a person with write access', () => {
  const condition = OCR.jobs.review.if;
  // A fork's PR would spend the owner's quota: only a PR from the calling repo is reviewed.
  assert.match(
    condition,
    /github\.event_name == 'pull_request_target'\s+&& github\.event\.pull_request\.head\.repo\.full_name == github\.repository/,
  );
  // A Dependabot PR is skipped by author, on a PR event only: a comment can still ask for one.
  const [prEvent, comment] = condition.split('|| (');
  assert.match(prEvent, /github\.event\.pull_request\.user\.login != 'dependabot\[bot\]'/);
  assert.doesNotMatch(comment, /dependabot/);
  assert.doesNotMatch(condition, /github\.actor/, 'the author of the PR, not who triggered it');
  assert.match(condition, /comment\.user\.type != 'Bot'/);
  assert.match(condition, /OWNER.*MEMBER.*COLLABORATOR/);
  assert.match(condition, /startsWith\(github\.event\.comment\.body, '\/open-code-review'\)/);
  const on = caller('ocr-review.yml').on;
  assert.deepEqual(Object.keys(on).sort(), ['issue_comment', 'pull_request_target']);
  assert.deepEqual(OCR.permissions, { contents: 'read', 'pull-requests': 'write' });
});

test('the ocr-review caller passes exactly the declared secrets, as job ocr', () => {
  const [[id, job]] = Object.entries(caller('ocr-review.yml').jobs);
  // The check run is named `<job id> / <job name>`: review_bot_checks refers to it.
  assert.equal(`${id} / ${OCR.jobs.review.name}`, 'ocr / OCR review');
  const declared = Object.keys(OCR.on.workflow_call.secrets).sort();
  assert.deepEqual(Object.keys(job.secrets).sort(), declared);
  for (const [name, value] of Object.entries(job.secrets)) {
    assert.equal(value, `\${{ secrets.${name} }}`);
  }
});

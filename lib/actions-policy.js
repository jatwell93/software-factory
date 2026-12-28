'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { ghReason } = require('./gh-error.js');
const { globToRegExp } = require('./glob.js');
const { ownerDoc } = require('./owner-docs.js');
const { eventsOf } = require('./triggers.js');

const TEMPLATES = path.join(__dirname, '..', 'templates', 'workflows');
const RULE = 'restrict_action_events';
const TARGET = 'pull_request_target';

/** Whether a policy applies to a workflow file, by its include and exclude paths. */
function covers(policy, name) {
  const file = `.github/workflows/${name}`;
  const matches = (list) => (list || []).some((p) => p === '~ALL' || globToRegExp(p).test(file));
  const { include, exclude } = policy.conditions?.workflow_path || {};
  return matches(include) && !matches(exclude);
}

/**
 * What the Actions policies stop: `blocked` lists the workflows a policy covers without
 * allowing one of their events, `uncovered` the pull_request_target workflows no policy
 * covers. Only an active policy with an event rule counts.
 *
 * @param {object[]} policies Policies as `actions/policies/<id>` returns them.
 * @param {{name: string, events: string[]}[]} workflows
 */
function judge(policies, workflows) {
  const rules = policies
    .filter((policy) => policy.enforcement === 'active')
    .flatMap((policy) =>
      (policy.rules || [])
        .filter((rule) => rule.type === RULE)
        .map((rule) => ({ policy, allowed: rule.parameters?.allowed_events || [] })),
    );
  const blocked = [];
  const uncovered = [];
  for (const { name, events } of workflows) {
    const mine = rules.filter(({ policy }) => covers(policy, name));
    for (const { policy, allowed } of mine) {
      // workflow_call is not an event of its own: the caller's event is what is judged.
      const refused = events.filter((e) => e !== 'workflow_call' && !allowed.includes(e));
      if (refused.length) blocked.push({ name, policy: policy.name, events: refused });
    }
    if (!mine.length && events.includes(TARGET)) uncovered.push(name);
  }
  return {
    blocked,
    uncovered,
    active: rules.length,
    targetAllowed: rules.some(({ allowed }) => allowed.includes(TARGET)),
  };
}

/** The factory's own callers as `judge` reads workflows, from the templates. */
const templateWorkflows = (names) =>
  names.map((name) => ({
    name,
    events: eventsOf(fs.readFileSync(path.join(TEMPLATES, name), 'utf8')),
  }));

/** How to let these workflows start: the files and every event they use. */
function policyFix(names, workflows) {
  const events = new Set(
    workflows.filter(({ name }) => names.includes(name)).flatMap((workflow) => workflow.events),
  );
  return [
    `Settings > Actions > Policies: a policy with enforcement Active, target ${names.map((n) => `.github/workflows/${n}`).join(', ')} (not all workflows), allowed events ${[...events].join(', ')}.`,
    `Details: ${ownerDoc('actionsPolicy')}`,
  ].join('\n');
}

/**
 * Whether GitHub lets a project's workflows start on the events they are written for.
 * Since 2 December 2026 a public repository runs no pull_request_target workflow unless
 * an Actions policy allows it, and a policy blocks every event it does not list. Either
 * way the run ends as `startup_failure` and posts no status, so a required check stays
 * missing and no pull request can merge.
 *
 * A workflow no policy covers still starts once any active policy allows
 * pull_request_target. GitHub does not document that, but three public repositories
 * showed it in December 2026 (in one, the guard failed to start until a policy that
 * names only ocr-review.yml was added), so it is ok, with a note.
 *
 * @returns {{status: 'ok'|'warn'|'fail'|'skip', detail: string, fix?: string}}
 */
function policyFinding(repo, workflows, gh) {
  let isPublic;
  let policies;
  try {
    isPublic = gh(['repo', 'view', '--json', 'visibility', '--jq', '.visibility']) === 'PUBLIC';
    const listed = JSON.parse(gh(['api', `repos/${repo}/actions/policies`])).policies || [];
    // The list leaves the conditions and rules out.
    policies = listed
      .filter((policy) => policy.enforcement === 'active')
      .map(({ id }) => JSON.parse(gh(['api', `repos/${repo}/actions/policies/${id}`])));
  } catch (error) {
    return { status: 'skip', detail: `could not ask GitHub (${ghReason(error)})` };
  }
  const { blocked, uncovered, active, targetAllowed } = judge(policies, workflows);
  if (blocked.length) {
    const what = blocked.map((b) => `${b.name} on ${b.events.join(', ')} (policy "${b.policy}")`);
    return {
      status: 'fail',
      detail: `an Actions policy stops ${what.join('; ')}: those runs end as startup_failure`,
      fix: policyFix([...new Set(blocked.map((b) => b.name))], workflows),
    };
  }
  if (isPublic && uncovered.length) {
    const names = uncovered.join(', ');
    if (targetAllowed) {
      return {
        status: 'ok',
        detail: `no policy blocks a workflow. None names ${names}: GitHub starts them because another policy allows ${TARGET}, so keep that policy, or name them in it`,
      };
    }
    return {
      status: active ? 'warn' : 'fail',
      detail: active
        ? `no Actions policy allows ${TARGET}, which GitHub blocks by default in a public repository, so ${names} may not start`
        : `GitHub blocks ${TARGET} by default in a public repository and no Actions policy allows it, so ${names} cannot start`,
      fix: policyFix(uncovered, workflows),
    };
  }
  return { status: 'ok', detail: 'every workflow may start on its events' };
}

module.exports = { judge, policyFinding, templateWorkflows };

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { defineContractTests } = require('../adapters/contract-suite.js');
const { createGsdAdapter, parsePlan, parseRoadmap, summaryStatus } = require('../adapters/gsd.js');

const PHASE = '.planning/phases/01-fix-one';

const ROADMAP = [
  '# Roadmap: Demo',
  '',
  '## Phase Details',
  '',
  '### Phase 1: Fix one',
  '**Goal**: fix it',
  '**Plans**: 3 plans',
  '',
  'Plans:',
  '- [ ] 01-01-PLAN.md — First thing',
  '- [ ] 01-02-PLAN.md — Needs the owner',
  '- [x] 01-03-PLAN.md — Done thing',
  '',
  '## Progress',
  '',
  '| Phase | Plans Complete | Status | Completed |',
  '|-------|----------------|--------|-----------|',
  '| 1. Fix one | 1/3 | In Progress | - |',
  '',
].join('\n');

const SIDECAR = ['merge: human', 'pr: per-change', 'no_go:', '  - docs/**', ''].join('\n');

const plan = (front = '', objective = 'Do it.') =>
  `---\nphase: 01-fix-one\n${front}\n---\n\n<objective>\n${objective}\n</objective>\n`;

const write = (root, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};
const read = (root, rel) => fs.readFileSync(path.join(root, rel), 'utf8');

/** A temp project holding exactly `files`, a map of relative path to text. */
function bare(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-'));
  for (const [rel, text] of Object.entries(files)) write(root, rel, text);
  return root;
}

/** A temp project with the canonical phase plus `extra`. */
const project = (extra = {}) =>
  bare({
    '.planning/ROADMAP.md': ROADMAP,
    [`${PHASE}/factory.yml`]: SIDECAR,
    [`${PHASE}/01-01-PLAN.md`]: plan('autonomous: true'),
    [`${PHASE}/01-02-PLAN.md`]: plan('depends_on: [01-01]\nautonomous: false'),
    [`${PHASE}/01-03-PLAN.md`]: plan('autonomous: true'),
    [`${PHASE}/01-03-SUMMARY.md`]: '---\nphase: 1\nstatus: complete\n---\n',
    ...extra,
  });

/** The tasks of a phase 19 whose plans have the given frontmatter, by plan number. */
function tasksWith(plans, extra = {}) {
  const files = { '.planning/ROADMAP.md': '### Phase 19: Card\n**Plans**: TBD\n', ...extra };
  for (const [n, front] of Object.entries(plans)) {
    files[`.planning/phases/19-card/19-${n}-PLAN.md`] = plan(front);
  }
  return createGsdAdapter({ root: bare(files) }).listTasks('card');
}

const now = () => new Date('2026-12-28T09:00:00Z');

defineContractTests('gsd', async () => {
  const root = project();
  return { adapter: createGsdAdapter({ root, now }), projectRoot: root };
});

test('the roadmap gives plan lines in both forms GSD writes', () => {
  const [phase, inserted] = parseRoadmap(
    [
      '### Phase 2: Core',
      '- [ ] 02-01: short form',
      '- [x] 02-02-PLAN.md — file form',
      '- [ ] 02-03-PLAN.md',
      '- [ ] **Phase 9: not a plan** — text',
      '### Phase 2.1: Hotfix (INSERTED)',
      '- [ ] 02.1-01-PLAN.md - hyphen',
      '## Progress',
      '- [ ] 02-09: not under a phase',
    ].join('\n'),
  );
  assert.deepEqual(
    phase.plans.map((p) => [p.planId, p.done, p.title]),
    [
      ['02-01', false, 'short form'],
      ['02-02', true, 'file form'],
      ['02-03', false, ''],
    ],
  );
  assert.equal(inserted.name, 'Hotfix');
  assert.deepEqual(
    inserted.plans.map((p) => [p.planId, p.title]),
    [['02.1-01', 'hyphen']],
  );
});

test('the tasks are the plan files, even when the roadmap says TBD', () => {
  const root = bare({
    '.planning/ROADMAP.md': '### Phase 20: Keys\n**Plans**: TBD\n',
    '.planning/phases/20-keys/20-01-PLAN.md': plan('autonomous: true', 'Store the key.\nMore.'),
    '.planning/phases/20-keys/20-01-PLAN-REVIEW.md': 'x',
    '.planning/phases/20-keys/20-CONTEXT.md': 'x',
  });
  const adapter = createGsdAdapter({ root });
  assert.deepEqual(adapter.listTasks('keys'), [
    { id: '20.1', title: 'Store the key.', done: false, owner: false, blockedBy: [] },
  ]);
  adapter.tickTask('keys', '20.1');
  assert.equal(adapter.listTasks('keys')[0].done, true);
  assert.equal(read(root, '.planning/ROADMAP.md'), '### Phase 20: Keys\n**Plans**: TBD\n');
});

test('a plan with neither a roadmap title nor an objective is named by its id', () => {
  const root = project({ [`${PHASE}/01-04-PLAN.md`]: 'no frontmatter' });
  assert.equal(createGsdAdapter({ root }).listTasks('fix-one')[3].title, 'Plan 01-04');
});

test('a long objective is cut at a word', () => {
  const { title } = parsePlan(plan('', 'word '.repeat(60)));
  assert.ok(title.length <= 121, title);
  assert.match(title, /word…$/);
});

test('a dependency may be a bare number, a quoted one or a plan id with its suffix', () => {
  const tasks = tasksWith({
    '01': '',
    '02': 'depends_on: [01]',
    '03': 'depends_on: ["01", "02"]',
    '04': 'depends_on: [19-01, 19-02-PLAN.md]',
    '05': 'depends_on: [18-02]',
  });
  assert.deepEqual(
    tasks.map((t) => [t.id, t.blockedBy]),
    [
      ['19.1', []],
      ['19.2', ['19.1']],
      ['19.3', ['19.1', '19.2']],
      ['19.4', ['19.1', '19.2']],
      ['19.5', ['18.2']],
    ],
  );
});

test('a plan with a slug is matched by its number, in depends_on and in the SUMMARY name', () => {
  const plans = {
    '01-auth-hardening': '',
    '02-api': 'depends_on: [19-01-auth-hardening]',
    '03-ui': 'depends_on: ["19-02-api-PLAN.md"]',
  };
  const done = '---\nstatus: complete\n---\n';
  const tasks = tasksWith(plans, {
    '.planning/phases/19-card/19-01-SUMMARY.md': done,
    '.planning/phases/19-card/19-02-api-SUMMARY.md': done,
  });
  assert.deepEqual(
    tasks.map((t) => [t.id, t.done, t.blockedBy]),
    [
      ['19.1', true, []],
      ['19.2', true, ['19.1']],
      ['19.3', false, ['19.2']],
    ],
  );
});

test('a dependency that names nothing is an error, not a dropped edge', () => {
  assert.throws(() => tasksWith({ '01': 'depends_on: [09]' }), /19\.9, which has no file/);
  assert.throws(() => tasksWith({ '01': 'depends_on: [19.1]' }), /not a plan id/);
  assert.throws(() => tasksWith({ '01': 'depends_on: ["Phase 18"]' }), /not a plan id/);
  assert.throws(() => tasksWith({ '01': 'depends_on: "19-02"' }), /must be a list/);
  assert.throws(() => tasksWith({ '01': 'depends_on: [' }), /19-01-PLAN\.md.*not valid YAML/);
});

test('a plan comes after the ones it depends on, whatever its number', () => {
  const ids = (plans) => tasksWith(plans).map((t) => t.id);
  assert.deepEqual(ids({ '06': 'depends_on: [07]', '07': '', '08': '', 10: '' }), [
    '19.7',
    '19.6',
    '19.8',
    '19.10',
  ]);
  assert.throws(
    () => ids({ '01': '', '02': 'depends_on: [03]', '03': 'depends_on: [02]' }),
    (error) => error.userError && /cycle among plans 19\.2, 19\.3/.test(error.message),
  );
});

test('a blocked SUMMARY leaves the plan open, a halted one hands it to the owner', () => {
  const state = (summary) => {
    const [task] = tasksWith(
      { '01': '' },
      { '.planning/phases/19-card/19-01-SUMMARY.md': summary },
    );
    return [task.done, task.owner];
  };
  assert.deepEqual(state('---\nstatus: complete\n---\n'), [true, false]);
  assert.deepEqual(state('no frontmatter'), [true, false]);
  assert.deepEqual(state('---\nstatus: blocked\n---\n'), [false, false]);
  assert.deepEqual(state('---\nstatus: "halted"\n---\n'), [false, true]);
  // Free text that is not valid YAML does not hide the status, and the body has none.
  assert.equal(summaryStatus('---\ndecisions:\n  - a: b: c\nstatus: blocked\n---\n'), 'blocked');
  assert.equal(summaryStatus('---\nphase: 1\n---\nstatus: blocked\n'), '');
});

test('a SUMMARY that says blocked is not ticked over', () => {
  const root = project({ [`${PHASE}/01-01-SUMMARY.md`]: '---\nstatus: blocked\n---\n' });
  assert.throws(() => createGsdAdapter({ root }).tickTask('fix-one', '1.1'), /says blocked/);
  assert.equal(read(root, '.planning/ROADMAP.md'), ROADMAP);
});

test('a superseded plan is no task, and nothing waits for it', () => {
  const tasks = tasksWith({ '01': 'status: superseded', '02': 'depends_on: [01]' });
  assert.deepEqual(
    tasks.map((t) => [t.id, t.blockedBy]),
    [['19.2', []]],
  );
});

test('two plan files for one task are an error', () => {
  const root = project({ [`${PHASE}/01-01-again-PLAN.md`]: plan() });
  assert.throws(
    () => createGsdAdapter({ root }).listTasks('fix-one'),
    /two plan files for task 1\.1/,
  );
});

test('the sidecar can make a plan an owner task', () => {
  const root = project({ [`${PHASE}/factory.yml`]: 'owner: ["01-01"]\n' });
  const owners = createGsdAdapter({ root })
    .listTasks('fix-one')
    .map((t) => t.owner);
  assert.deepEqual(owners, [true, true, false]);
});

test('tick writes a SUMMARY and one roadmap line, keeps CRLF, and leaves an existing SUMMARY', () => {
  const crlf = ROADMAP.replace(/\n/g, '\r\n');
  const root = project({ '.planning/ROADMAP.md': crlf });
  const adapter = createGsdAdapter({ root, now });
  adapter.tickTask('fix-one', '1.1');
  assert.equal(
    read(root, '.planning/ROADMAP.md'),
    crlf.replace('- [ ] 01-01-PLAN', '- [x] 01-01-PLAN'),
  );
  assert.match(
    read(root, `${PHASE}/01-01-SUMMARY.md`),
    /^---\nphase: 01-fix-one\nplan: 01\ncompleted: 2026-12-28\nstatus: complete\n---\n/,
  );
  write(root, `${PHASE}/01-02-SUMMARY.md`, 'mine');
  adapter.tickTask('fix-one', '1.2');
  assert.equal(read(root, `${PHASE}/01-02-SUMMARY.md`), 'mine');
  assert.match(read(root, '.planning/ROADMAP.md'), /- \[x\] 01-02-PLAN/);
});

test('a phase of a shipped milestone is archived and keeps its name', () => {
  const root = project({
    '.planning/milestones/v0.9-phases/00-old-one/00-01-PLAN.md': plan('depends_on: ['),
    '.planning/milestones/v0.9-ROADMAP.md': '### Phase 0: Old one\n',
  });
  const adapter = createGsdAdapter({ root });
  assert.deepEqual(adapter.listChanges(), [{ id: 'fix-one' }]);
  assert.equal(adapter.isArchived('old-one'), true);
  assert.equal(adapter.archivedTitle('old-one'), 'Old one');
  assert.throws(() => adapter.listTasks('old-one'), /no active change/);
});

test('a current phase wins over a shipped one of the same name', () => {
  const root = project({ '.planning/milestones/v0.9-phases/00-fix-one/x.md': 'x' });
  const adapter = createGsdAdapter({ root });
  assert.equal(adapter.isArchived('fix-one'), false);
  assert.equal(adapter.listTasks('fix-one').length, 3);
});

test('a slug two phases share is listed for neither', () => {
  const root = project({ '.planning/phases/02-fix-one/x.md': 'x' });
  const adapter = createGsdAdapter({ root });
  assert.deepEqual(adapter.listChanges(), []);
  assert.throws(() => adapter.listTasks('fix-one'), /no active change/);
  assert.equal(adapter.isArchived('fix-one'), false);
});

test('archive writes the marker and nothing else', () => {
  const root = project();
  const adapter = createGsdAdapter({ root, now });
  adapter.archive('fix-one');
  assert.equal(read(root, `${PHASE}/ARCHIVED`), 'archived: 2026-12-28\n');
  assert.equal(read(root, '.planning/ROADMAP.md'), ROADMAP);
  assert.throws(() => adapter.archive('fix-one'), /no active change/);
});

test('scaffold numbers above every phase seen, backlog aside, and writes before the Progress table', () => {
  const root = project({
    '.planning/ROADMAP.md': ROADMAP.replace(
      '# Roadmap: Demo',
      '# Demo\n\nPhases 20–23, Phase 999.1',
    ),
    '.planning/phases/999.1-parked/x.md': 'x',
  });
  const adapter = createGsdAdapter({ root });
  assert.deepEqual(adapter.scaffold('new-thing', { title: 'New thing' }), {
    path: '.planning/phases/24-new-thing',
  });
  assert.match(
    read(root, '.planning/ROADMAP.md'),
    /\n\n### Phase 24: New thing\n\n\*\*Plans\*\*: TBD\n\n## Progress\n/,
  );
  assert.deepEqual(adapter.listTasks('new-thing'), []);
  assert.throws(() => adapter.scaffold('Fix-Thing'), /lowercase/);
  assert.throws(() => adapter.scaffold('ok', { title: 'a\nb' }), /line break/);
});

test('scaffold and setup ask for GSD when there is no roadmap, and write nothing', () => {
  const root = bare({});
  assert.throws(() => createGsdAdapter({ root }).scaffold('new-thing'), /gsd-new-project/);
  assert.throws(() => createGsdAdapter({ root }).setup(root), /gsd-new-project/);
  assert.deepEqual(fs.readdirSync(root), []);
});

test('changesIn names each phase directory a path is under, and no other path', () => {
  const adapter = createGsdAdapter({ root: bare({}) });
  assert.deepEqual(
    adapter.changesIn([
      '.planning/phases/01-fix-one/01-01-PLAN.md',
      '.planning/phases/01-fix-one/factory.yml',
      '.planning/phases/15-3-tier-billing/x.md',
      '.planning/ROADMAP.md',
      '.planning/milestones/v1.1-phases/11-old/x.md',
      'src/.planning/phases/03-nested/x.md',
    ]),
    ['fix-one', '3-tier-billing'],
  );
});

test('an adapter reading a branch is read-only and still reads', () => {
  const root = project();
  const at = (rel) => path.join(root, rel);
  const source = {
    read: (rel) => (fs.existsSync(at(rel)) ? read(root, rel) : null),
    list: (rel) =>
      fs.existsSync(at(rel))
        ? fs
            .readdirSync(at(rel), { withFileTypes: true })
            .map((e) => ({ name: e.name, dir: e.isDirectory() }))
        : [],
  };
  const adapter = createGsdAdapter({ root: '/nowhere', source });
  assert.equal(adapter.listTasks('fix-one').length, 3);
  for (const change of [
    () => adapter.tickTask('fix-one', '1.1'),
    () => adapter.archive('fix-one'),
    () => adapter.scaffold('x'),
  ]) {
    assert.throws(change, /read-only/);
  }
});

test('an id that is not a plain slug is never found', () => {
  const adapter = createGsdAdapter({ root: project() });
  for (const id of ['../x', 'a/b', '', '..', undefined]) {
    assert.equal(adapter.isArchived(id), false);
    assert.throws(() => adapter.listTasks(id), /no active change/);
  }
});

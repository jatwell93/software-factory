'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { skillsFor, skillText } = require('../lib/skills.js');
const { runInit } = require('../lib/init.js');
const { runDoctor } = require('../lib/doctor.js');
const { runUpgrade } = require('../lib/upgrade.js');

const REF = 'a'.repeat(40);
const read = (...parts) => fs.readFileSync(path.join(...parts), 'utf8');

/** A git checkout of a small Node project with one CI workflow, set up for GSD. */
function initialised() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-skills-'));
  const git = (args) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: 'pipe' }).trim();
  git(['init', '-q']);
  git(['remote', 'add', 'origin', 'https://github.com/octo/app.git']);
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { test: 'x' } }));
  fs.writeFileSync(path.join(root, 'package-lock.json'), '{}');
  fs.mkdirSync(path.join(root, '.github', 'workflows'), { recursive: true });
  fs.writeFileSync(path.join(root, '.github', 'workflows', 'ci.yml'), 'name: CI\non: push\n');
  fs.mkdirSync(path.join(root, '.planning'));
  fs.writeFileSync(path.join(root, '.planning', 'ROADMAP.md'), '# Roadmap\n');
  const options = { root, ref: REF, specSource: 'gsd', labels: false, adapterSetup: false };
  runInit(options, { git, gh: () => '', setup: () => {} });
  return { root, git };
}

const offline = () => {
  throw new Error('offline');
};
const find = (results, name) => results.find((r) => r.name === name);

test('a GSD project gets its own run-spec and the shared babysit-pr, and nothing else', () => {
  const { root } = initialised();
  assert.deepEqual(skillsFor('gsd'), ['run-spec', 'babysit-pr']);
  assert.deepEqual(fs.readdirSync(path.join(root, '.claude', 'skills')).sort(), [
    'babysit-pr',
    'run-spec',
  ]);
  assert.equal(
    read(root, '.claude', 'skills', 'run-spec', 'SKILL.md'),
    read(__dirname, '..', 'skills', 'gsd', 'run-spec', 'SKILL.md'),
  );
  assert.equal(skillText('babysit-pr', 'gsd'), skillText('babysit-pr', 'openspec'));
});

test('upgrade refreshes a GSD project to its own run-spec', () => {
  const { root } = initialised();
  const installed = path.join(root, '.claude', 'skills', 'run-spec', 'SKILL.md');
  fs.writeFileSync(installed, 'an older run-spec\n');
  const NEW = 'b'.repeat(40);
  runUpgrade({ root, ref: NEW, checkoutCommit: NEW }, { gh: () => NEW });
  assert.equal(read(installed), skillText('run-spec', 'gsd'));
});

test('doctor fails until the plans are in git, and asks for no GSD install', () => {
  const { root, git } = initialised();
  const before = runDoctor(root, { git, gh: offline });
  assert.equal(find(before, 'adapter').status, 'ok');
  assert.equal(find(before, 'skills').status, 'ok');
  assert.equal(find(before, 'paul install'), undefined);
  assert.equal(find(before, 'gsd plans').status, 'fail');
  assert.match(find(before, 'gsd plans').fix, /commit_docs/);

  git(['add', '.planning']);
  assert.equal(find(runDoctor(root, { git, gh: offline }), 'gsd plans').status, 'ok');
  assert.equal(find(runDoctor(root, { git: offline, gh: offline }), 'gsd plans').status, 'skip');
});

test('the GSD run-spec stands on its own: no other framework, no installed GSD', () => {
  const text = skillText('run-spec', 'gsd');
  assert.doesNotMatch(text, /paul|openspec|UNIFY/i);
  assert.match(text, /GSD is not installed here/);
  assert.match(text, /Ignore a plan's\s+`<execution_context>`/);
  assert.match(text, /Stop at a `checkpoint:\*` task/);
  assert.match(text, /never report it as passed/);
});

test('the GSD run-spec records a plan in all four files and leaves phase completion to the owner', () => {
  const text = skillText('run-spec', 'gsd');
  const start = text.indexOf("### Record the plan in GSD's files");
  const section = text.slice(start, text.indexOf('## 4. Check, push, open the PR'));
  for (const name of ['SUMMARY', 'ROADMAP', 'STATE', 'REQUIREMENTS']) {
    assert.ok(section.includes(`**${name}.**`), name);
  }
  assert.match(section, /^ +status: complete$/m, 'the adapter and GSD both read this key');
  assert.match(section, /Never tick the phase\s+itself/);
  assert.match(text, /still needs\s+`\/gsd-verify-work`/);
});

test('the GSD run-spec keeps the rules the router and babysit-round depend on', () => {
  const text = skillText('run-spec', 'gsd');
  assert.match(text, /Factory-Task: <task-number>/);
  assert.match(text, /Factory-Task: archive/);
  assert.match(text, /<phase-dir>\/ARCHIVED/);
});

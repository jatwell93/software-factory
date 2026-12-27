'use strict';

/**
 * The GSD spec-source adapter (open-gsd/gsd-core). A GSD project keeps its plan
 * under `.planning/`:
 *
 *   .planning/ROADMAP.md                            `### Phase N: Name`, and sometimes
 *                                                   `- [ ] 01-02-PLAN.md — description`
 *   .planning/phases/<NN-slug>/<NN-NN>-PLAN.md      one per plan, YAML frontmatter
 *   .planning/phases/<NN-slug>/<NN-NN>-SUMMARY.md   written when the plan is done
 *   .planning/milestones/<version>-phases/<NN-slug>/  phases of a shipped milestone
 *
 * A change is a phase directory (its id is the slug without the number), a task is a
 * plan file (`01-02` is `1.2`). The tasks come from the plan files, not the roadmap:
 * GSD can leave `Plans: TBD` there for a phase that is fully planned.
 *
 * Two files of the factory's own sit in the phase directory, as for PAUL:
 * `factory.yml` (settings) and `ARCHIVED` (written by archive(); GSD ignores it).
 *
 * The adapter never runs GSD. Its rules for a plan's state follow GSD's:
 *   - a SUMMARY completes its plan unless its status is `blocked`;
 *   - `halted` is a designed stop that GSD does not build past. The factory cannot
 *     decide what follows, so the plan stays open as an owner task;
 *   - a plan marked `status: superseded` is no work at all, so it is not a task.
 */

const fs = require('node:fs');
const path = require('node:path');
const YAML = require('yaml');
const { idProblem, titleProblem } = require('../lib/change-id.js');
const { fsSource } = require('./openspec.js');
const { normalNumber, parseSidecar, taskIdOf } = require('./paul.js');

const NAME = 'gsd';
const PLANNING = '.planning';
const PHASES = `${PLANNING}/phases`;
const MILESTONES = `${PLANNING}/milestones`;
const ROADMAP = `${PLANNING}/ROADMAP.md`;
const MARKER = 'ARCHIVED';
const SIDECAR = 'factory.yml';
const TITLE_MAX = 120;
/** GSD parks backlog items as phases 999.x: they are not part of the numbering. */
const BACKLOG = 999;

const PHASE_DIR = /^(\d+(?:\.\d+)?)-([a-z0-9][a-z0-9-]*)$/;
const PHASE_HEADING =
  /^#{2,4}\s+Phase\s+(\d+(?:\.\d+)?):\s*(.*?)\s*(?:\(INSERTED\)|\[INSERTED\])?\s*$/;
// `01-02: text`, `01-02-PLAN.md — text`, or either with no text.
const PLAN_LINE =
  /^\s*- \[([ xX])\] (?:\*\*)?(\d+(?:\.\d+)?-\d+)(?:-[^\s:*]+)?(?:\*\*)?(?:(?::|\s+[—–-])\s*(.*))?\s*$/;
const PLAN_FILE = /^((\d+(?:\.\d+)?-\d+)(?:-.+)?)-PLAN\.md$/;
const FRONTMATTER = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/;

class GsdFormatError extends Error {
  /** A file of the project is wrong, not the run: callers report it instead of crashing. */
  userError = true;
}

/**
 * The phases of a roadmap: number, name and plan lines, in file order.
 * @returns {{num: string, name: string, plans: {line: number, done: boolean, planId: string, title: string}[]}[]}
 */
function parseRoadmap(text) {
  const phases = [];
  let current = null;
  (text || '').split(/\r?\n/).forEach((line, i) => {
    const heading = PHASE_HEADING.exec(line);
    if (heading) {
      current = { num: normalNumber(heading[1]), name: heading[2], plans: [] };
      phases.push(current);
      return;
    }
    if (/^#{1,3}\s/.test(line)) current = null;
    const plan = current && PLAN_LINE.exec(line);
    if (plan) {
      current.plans.push({
        line: i,
        done: plan[1] !== ' ',
        planId: plan[2],
        title: (plan[3] || '').trim(),
      });
    }
  });
  return phases;
}

/** The first line of the plan's <objective>, cut at a word when it is long. */
function objectiveOf(text) {
  const body = /<objective>([\s\S]*?)<\/objective>/.exec(text);
  const line = ((body && body[1]) || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);
  if (!line || line.length <= TITLE_MAX) return line || '';
  return `${line.slice(0, TITLE_MAX).replace(/\s+\S*$/, '')}…`;
}

/** A plan file as {owner, superseded, dependsOn, title}. `where` names it in an error. */
function parsePlan(text, where = 'PLAN.md') {
  const m = FRONTMATTER.exec(text);
  let front = {};
  try {
    front = (m && YAML.parse(m[1])) || {};
  } catch (error) {
    throw new GsdFormatError(
      `${where}: the frontmatter is not valid YAML: ${error.message.split('\n')[0]}`,
    );
  }
  const dependsOn = front.depends_on ?? [];
  if (!Array.isArray(dependsOn)) {
    throw new GsdFormatError(`${where}: depends_on must be a list`);
  }
  return {
    // A plan that needs the user at a checkpoint cannot run unattended.
    owner: front.autonomous === false,
    superseded: String(front.status ?? '').toLowerCase() === 'superseded',
    dependsOn,
    title: objectiveOf(text),
  };
}

/**
 * A SUMMARY's status, lowercase, or '' when it gives none (GSD counts that as done).
 * Read as one line, not as YAML: agents write free text in the other keys, and one
 * unquoted colon there must not make a finished plan unreadable.
 */
function summaryStatus(text) {
  const m = FRONTMATTER.exec(text);
  const status = m && /^status:[ \t]*["']?([A-Za-z-]+)/m.exec(m[1]);
  return status ? status[1].toLowerCase() : '';
}

/**
 * One depends_on entry as a task id. GSD accepts a plan id (`20-01`), also with its slug
 * or file name (`20-01-auth`, `20-01-PLAN.md`), and the bare number of a plan in the same
 * phase, which YAML may read as a number: `07` arrives as 7.
 */
function dependencyId(value, phaseNum, where) {
  const text = String(value).trim();
  if (/^\d+$/.test(text)) return `${phaseNum}.${Number(text)}`;
  const full = /^(\d+(?:\.\d+)?-\d+)(?:-\S+)?$/.exec(text);
  if (typeof value === 'string' && full) return taskIdOf(full[1]);
  throw new GsdFormatError(
    `${where}: depends_on ${JSON.stringify(value)} is not a plan id such as "01-03" or 03`,
  );
}

/**
 * The tasks with every dependency before what needs it, lowest plan number first. The
 * router runs the first open task and does not read blockedBy, so this order is what
 * keeps a plan from being built before the one it depends on.
 */
function inDependencyOrder(tasks, where) {
  const inPhase = new Set(tasks.map((t) => t.id));
  const placed = new Set();
  const left = [...tasks];
  const ordered = [];
  while (left.length) {
    const next = left.findIndex((t) =>
      t.blockedBy.every((id) => !inPhase.has(id) || placed.has(id)),
    );
    if (next === -1) {
      const ids = left.map((t) => t.id).join(', ');
      throw new GsdFormatError(`${where}: depends_on has a cycle among plans ${ids}`);
    }
    const [task] = left.splice(next, 1);
    placed.add(task.id);
    ordered.push(task);
  }
  return ordered;
}

/** The highest phase number a roadmap names anywhere, ranges and shipped phases included. */
function highestPhase(text) {
  const numbers = [...(text || '').matchAll(/\bPhases?\s+(\d+)(?:\.\d+)?(?:\s*[–-]\s*(\d+))?/g)]
    .flatMap((m) => [Number(m[1]), Number(m[2] || 0)])
    .filter((n) => n < BACKLOG);
  return Math.max(0, ...numbers);
}

/**
 * @param {object} [options]
 * @param {string} [options.root] The project root, the folder that holds .planning/.
 * @param {{read: Function, list: Function}} [options.source] Read another place than the
 *   disk (a branch, through the GitHub contents API); an adapter with one is read-only.
 * @param {number} [options.maxIdLength] The longest id scaffold accepts.
 * @param {() => Date} [options.now]
 */
function createGsdAdapter({
  root = process.cwd(),
  source = null,
  maxIdLength = 42,
  now = () => new Date(),
} = {}) {
  const src = source || fsSource(root);
  const writable = () => {
    if (source) throw new Error('this adapter reads a branch and is read-only');
  };

  /** Phase directories under `parent` as {path, num, slug}, in number order. Other names are skipped. */
  const phasesIn = (parent) =>
    src
      .list(parent)
      .filter((e) => e.dir)
      .map((e) => ({ name: e.name, match: PHASE_DIR.exec(e.name) }))
      .filter((e) => e.match)
      .map((e) => ({
        path: `${parent}/${e.name}`,
        num: normalNumber(e.match[1]),
        slug: e.match[2],
      }))
      .sort((a, b) => a.path.localeCompare(b.path, 'en', { numeric: true }));

  const current = () => phasesIn(PHASES);

  /** The phases GSD moved away when their milestone shipped. */
  const shipped = () =>
    src
      .list(MILESTONES)
      .filter((e) => e.dir && e.name.endsWith('-phases'))
      .flatMap((e) => phasesIn(`${MILESTONES}/${e.name}`));

  const marked = (phase) => src.read(`${phase.path}/${MARKER}`) !== null;

  /** The phase of a change id among the current ones, or null: unknown, or a slug two phases share. */
  const phaseOf = (changeId) => {
    if (typeof changeId !== 'string') return null;
    const found = current().filter((p) => p.slug === changeId);
    return found.length === 1 ? found[0] : null;
  };

  const need = (changeId) => {
    const phase = phaseOf(changeId);
    if (!phase || marked(phase)) throw new Error(`no active change ${changeId}`);
    return phase;
  };

  /** The archived phase of a change id, or null. A current phase wins over a shipped one of the same name. */
  const archivedPhase = (changeId) => {
    if (typeof changeId !== 'string') return null;
    const same = current().filter((p) => p.slug === changeId);
    if (same.length) return same.length === 1 && marked(same[0]) ? same[0] : null;
    return shipped().find((p) => p.slug === changeId) || null;
  };

  const roadmapPhase = (phase) =>
    parseRoadmap(src.read(ROADMAP)).find((p) => p.num === phase.num) || null;

  /** A phase's name in the roadmap, else in the archived roadmap of a shipped milestone. */
  const nameOf = (phase) => {
    const live = roadmapPhase(phase);
    if (live) return live.name;
    for (const entry of src.list(MILESTONES)) {
      if (entry.dir || !entry.name.endsWith('-ROADMAP.md')) continue;
      const text = src.read(`${MILESTONES}/${entry.name}`);
      const found = parseRoadmap(text).find((p) => p.num === phase.num);
      if (found) return found.name;
    }
    return '';
  };

  const sidecarOf = (phase) => parseSidecar(src.read(`${phase.path}/${SIDECAR}`));

  /** The phase's plan files as {id, file, summary, parsed plan}, in plan-number order. */
  const plansOf = (phase) => {
    const names = new Set(
      src
        .list(phase.path)
        .filter((e) => !e.dir)
        .map((e) => e.name),
    );
    const plans = [...names]
      .map((name) => PLAN_FILE.exec(name))
      .filter(Boolean)
      .map(([file, base, planId]) => {
        // GSD's executor drops a plan's slug from the SUMMARY name, and GSD reads either.
        const own = `${base}-SUMMARY.md`;
        const summary = names.has(own) ? own : `${planId}-SUMMARY.md`;
        return {
          id: taskIdOf(planId),
          planId,
          file,
          summary: `${phase.path}/${summary}`,
          status: names.has(summary) ? summaryStatus(src.read(`${phase.path}/${summary}`)) : null,
          ...parsePlan(src.read(`${phase.path}/${file}`), file),
        };
      })
      .sort((a, b) => a.id.localeCompare(b.id, 'en', { numeric: true }));
    const twice = plans.find((p, i) => i > 0 && plans[i - 1].id === p.id);
    if (twice) throw new GsdFormatError(`${phase.path}: two plan files for task ${twice.id}`);
    return plans;
  };

  /** A plan's dependencies as task ids. One that names no plan of its own phase is an error. */
  const blockersOf = (plan, phase, plans) =>
    plan.dependsOn
      .map((value) => dependencyId(value, phase.num, plan.file))
      .filter((id) => {
        const target = plans.find((p) => p.id === id);
        const own = id.slice(0, id.lastIndexOf('.')) === phase.num;
        if (own && !target) {
          throw new GsdFormatError(`${plan.file}: depends_on names plan ${id}, which has no file`);
        }
        // Superseded work is never done, so nothing may wait for it.
        return !target?.superseded;
      });

  const tasksOf = (phase) => {
    const plans = plansOf(phase);
    const { owner } = sidecarOf(phase);
    const lines = roadmapPhase(phase)?.plans || [];
    const titleOf = (plan) =>
      lines.find((l) => taskIdOf(l.planId) === plan.id)?.title ||
      plan.title ||
      `Plan ${plan.planId}`;
    const tasks = plans
      .filter((plan) => !plan.superseded)
      .map((plan) => ({
        id: plan.id,
        title: titleOf(plan),
        done: plan.status !== null && plan.status !== 'blocked' && plan.status !== 'halted',
        owner: plan.owner || plan.status === 'halted' || owner.has(plan.id),
        blockedBy: blockersOf(plan, phase, plans),
      }));
    return inDependencyOrder(tasks, phase.path);
  };

  /** Ticks the plan's roadmap line, when the roadmap has one. */
  const tickRoadmap = (phase, taskId) => {
    const line = roadmapPhase(phase)?.plans.find((p) => taskIdOf(p.planId) === taskId);
    if (!line || line.done) return;
    const file = path.join(root, ROADMAP);
    // Split on the line ending but keep it, so a CRLF file stays CRLF.
    const rows = fs.readFileSync(file, 'utf8').split(/(?<=\n)/);
    rows[line.line] = rows[line.line].replace('- [ ] ', '- [x] ');
    fs.writeFileSync(file, rows.join(''));
  };

  const today = () => now().toISOString().slice(0, 10);

  return {
    name: NAME,

    listChanges() {
      const phases = current();
      return phases
        .filter((p) => phases.filter((other) => other.slug === p.slug).length === 1 && !marked(p))
        .map((p) => ({ id: p.slug }));
    },

    listTasks: (changeId) => tasksOf(need(changeId)),

    readAutonomy: (changeId) => sidecarOf(need(changeId)).autonomy,

    tickTask(changeId, taskId) {
      writable();
      const phase = need(changeId);
      const plan = plansOf(phase).find((p) => p.id === taskId && !p.superseded);
      if (!plan) throw new Error(`no task ${taskId} in ${changeId}`);
      if (plan.status === 'blocked' || plan.status === 'halted') {
        throw new Error(`task ${taskId}: its SUMMARY says ${plan.status}, so it cannot be ticked`);
      }
      if (plan.status === null) {
        const [, planNumber] = plan.planId.split('-');
        const text = [
          '---',
          `phase: ${path.posix.basename(phase.path)}`,
          `plan: ${planNumber}`,
          `completed: ${today()}`,
          'status: complete',
          '---',
          '',
          `# Plan ${taskId} Summary`,
          '',
          'Marked done by the factory.',
          '',
        ].join('\n');
        fs.writeFileSync(path.join(root, plan.summary), text);
      }
      tickRoadmap(phase, taskId);
    },

    archive(changeId) {
      writable();
      const phase = need(changeId);
      fs.writeFileSync(path.join(root, phase.path, MARKER), `archived: ${today()}\n`);
    },

    scaffold(changeId, { title } = {}) {
      writable();
      const problem = idProblem(changeId, maxIdLength);
      if (problem) throw new Error(problem);
      const titleIssue = title === undefined ? '' : titleProblem(title);
      if (titleIssue) throw new Error(titleIssue);
      if (current().some((p) => p.slug === changeId)) throw new Error(`change ${changeId} exists`);
      const text = src.read(ROADMAP);
      if (text === null) throw new Error(`no ${ROADMAP}: run /gsd-new-project first`);
      // Phase numbers are never reused, so the next is above every one seen anywhere.
      const seen = [...current(), ...shipped()]
        .map((p) => Number(p.num.split('.')[0]))
        .filter((n) => n < BACKLOG);
      const number = String(Math.max(highestPhase(text), ...seen) + 1);
      const dir = `${PHASES}/${number.padStart(2, '0')}-${changeId}`;
      fs.mkdirSync(path.join(root, dir), { recursive: true });
      fs.writeFileSync(path.join(root, dir, SIDECAR), 'merge: human\n');
      const nl = text.includes('\r\n') ? '\r\n' : '\n';
      const section = [`### Phase ${number}: ${title || changeId}`, '', '**Plans**: TBD', ''].join(
        nl,
      );
      // The phase details come before the Progress table that ends a GSD roadmap.
      const progress = text.search(/^## Progress[ \t]*\r?$/m);
      const head = (progress === -1 ? text : text.slice(0, progress)).replace(/\s*$/, '');
      const tail = progress === -1 ? '' : nl + text.slice(progress);
      fs.writeFileSync(path.join(root, ROADMAP), `${head}${nl}${nl}${section}${tail}`);
      return { path: dir };
    },

    setup(projectRoot) {
      writable();
      // GSD's installer is not run from here: a project is set up with GSD itself.
      if (!fs.existsSync(path.join(projectRoot, ROADMAP))) {
        throw new Error(`no ${ROADMAP}: run /gsd-new-project first`);
      }
      return { changed: false };
    },

    isArchived: (changeId) => archivedPhase(changeId) !== null,

    archivedTitle(changeId) {
      const phase = archivedPhase(changeId);
      return phase ? nameOf(phase) : '';
    },

    /** Pure: it reads no file, so a phase a PR deletes still counts. */
    changesIn(paths) {
      const slugs = paths
        .map((p) => /^\.planning\/phases\/([^/]+)\//.exec(p.trim()))
        .map((m) => m && PHASE_DIR.exec(m[1]))
        .filter(Boolean)
        .map((m) => m[2]);
      return [...new Set(slugs)];
    },
  };
}

module.exports = { NAME, GsdFormatError, createGsdAdapter, parsePlan, parseRoadmap, summaryStatus };

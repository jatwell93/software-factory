'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { CALLERS, renderCaller } = require('./callers.js');
const { FACTORY_REPO, readPins, setPins } = require('./pin.js');
const { ghReason } = require('./gh-error.js');
const { sameText } = require('./text.js');
const { usage } = require('./init.js');
const { loadConfig } = require('./config.js');
const { skillsFor, skillText } = require('./skills.js');
const { grantPermissions, missingPermissions } = require('./permissions.js');
const { addDispatch, missingDispatch } = require('./triggers.js');

/** The project's spec source, or null when its config cannot be read (doctor reports that). */
function specSourceOf(root) {
  try {
    return loadConfig(root).spec_source;
  } catch {
    return null;
  }
}

/**
 * Moves a project's pin to `ref`: the `uses:` ref and the `factory_ref` input in
 * each caller workflow, and the five skills when this checkout is that commit.
 * Only the pin is rewritten, so a project's own edits to a caller's triggers stay.
 * Nothing is written when the ref is not on GitHub: every workflow would break.
 *
 * A caller the project lacks is only a warning, because it may have been deleted on
 * purpose. With `addMissing` it is written from this checkout's template at `ref`,
 * which needs the checkout to be that commit and a readable config.
 *
 * @param {object} options root, ref (40-character SHA or v* tag), checkoutCommit
 *   (the commit this factory checkout is on), skills (false leaves them), dryRun,
 *   addMissing (write the callers the project lacks).
 * @param {{gh: Function}} io Runs in the project root.
 * @returns {{files: object[], warnings: string[], commit: string}}
 */
function runUpgrade(options, io) {
  const { root, ref } = options;
  setPins('', ref); // a ref that is not a SHA or v* tag throws before anything else
  let commit;
  try {
    commit = io.gh(['api', `repos/${FACTORY_REPO}/commits/${ref}`, '--jq', '.sha']);
  } catch (error) {
    throw usage(
      `cannot confirm ${ref} exists in ${FACTORY_REPO} (${ghReason(error)}): push it first`,
    );
  }
  const warnings = [];
  const plan = [];
  const shortCallers = [];
  const noTrigger = [];
  const notAdded = [];
  let config; // read once, and only when a missing caller is to be written
  for (const name of CALLERS) {
    const rel = `.github/workflows/${name}`;
    const file = path.join(root, rel);
    if (!fs.existsSync(file)) {
      if (!options.addMissing) {
        warnings.push(
          `${rel} is missing: rerun with --add-missing, or run factory-init.js, to write it`,
        );
      } else if (options.checkoutCommit !== commit) {
        // The checkout's template is the target's only when the checkout is that commit.
        notAdded.push(name);
      } else {
        try {
          config ??= loadConfig(root);
          const text = renderCaller(name, { factoryRef: ref, config });
          plan.push({ path: rel, status: 'created', note: `added at ${ref}`, text });
        } catch (error) {
          warnings.push(`${rel} is missing and was not added: ${error.message}`);
        }
      }
      continue;
    }
    const text = fs.readFileSync(file, 'utf8');
    const pins = readPins(text);
    if (pins.uses.length === 0) {
      plan.push({ path: rel, status: 'skipped', note: 'does not call the factory' });
      continue;
    }
    const from = [...new Set([...pins.uses, ...pins.inputs])].join(', ');
    const next = setPins(text, ref);
    const short = missingPermissions(text, name);
    // The checkout's templates say what the target commit needs only when it is that commit.
    const grant = short.length > 0 && options.checkoutCommit === commit;
    if (short.length > 0 && !grant) shortCallers.push(name);
    let body = grant ? grantPermissions(next.text, short) : next.text;
    const notes = [];
    if (next.changed > 0) notes.push(`${from} -> ${ref}`);
    if (grant) notes.push(`permissions raised: ${short.map(([s, l]) => `${s}: ${l}`).join(', ')}`);
    if (missingDispatch(text, name)) {
      const added = options.checkoutCommit === commit ? addDispatch(body, name) : null;
      if (added === null) noTrigger.push(name);
      else {
        body = added;
        notes.push('workflow_dispatch trigger added');
      }
    }
    plan.push(
      notes.length === 0
        ? { path: rel, status: 'unchanged' }
        : { path: rel, status: 'updated', note: notes.join('; '), text: body },
    );
  }
  if (notAdded.length > 0) {
    warnings.push(
      `${notAdded.join(', ')} missing and not added: this factory checkout is at ${options.checkoutCommit.slice(0, 7)}, not ${commit.slice(0, 7)}, so its templates are not the target's. Check out ${ref} in the factory repo and run upgrade again.`,
    );
  }
  if (shortCallers.length > 0) {
    warnings.push(
      `${shortCallers.join(', ')} grant less than this factory checkout's version needs, and a run fails at startup until they do: check out ${ref} in the factory repo and run upgrade again.`,
    );
  }
  if (noTrigger.length > 0) {
    warnings.push(
      `${noTrigger.join(', ')} cannot be dispatched by hand, so a status GitHub never started a run for is not recovered: check out ${ref} in the factory repo and run upgrade again, or add the workflow_dispatch trigger from the template by hand.`,
    );
  }
  if (options.skills !== false) {
    if (options.checkoutCommit === commit) {
      const specSource = specSourceOf(root);
      if (specSource === null) {
        // Which skill set to write depends on spec_source: guessing one could replace a
        // PAUL project's run-spec with the OpenSpec one and add skills it must not have.
        warnings.push(
          'skills not updated: factory.config.yml cannot be read, so the spec source is unknown. Run doctor, fix the config, then run upgrade again.',
        );
      }
      for (const skill of specSource === null ? [] : skillsFor(specSource)) {
        const rel = `.claude/skills/${skill}/SKILL.md`;
        const file = path.join(root, rel);
        const text = skillText(skill, specSource);
        const have = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
        if (have !== null && sameText(have, text)) plan.push({ path: rel, status: 'unchanged' });
        else plan.push({ path: rel, status: have === null ? 'created' : 'updated', text });
      }
    } else {
      warnings.push(
        `skills not updated: this factory checkout is at ${options.checkoutCommit.slice(0, 7)}, not ${commit.slice(0, 7)}. Check out ${ref} in the factory repo and run upgrade again.`,
      );
    }
  }
  if (!options.dryRun) {
    for (const item of plan) {
      if (!item.text) continue;
      const file = path.join(root, item.path);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, item.text);
    }
  }
  return { files: plan.map(({ text, ...rest }) => rest), warnings, commit };
}

module.exports = { runUpgrade };

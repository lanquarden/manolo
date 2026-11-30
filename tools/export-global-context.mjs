#!/usr/bin/env node
import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';

const SKILLS = ['domain-modeling', 'grill-with-docs', 'grilling', 'orchestration', 'statechart', 'verification', 'writing-for-agents'];
const PREFIX = '.agents/skills/';
const FILE_BYTES = 64 * 1024;
const BUNDLE_BYTES = 256 * 1024;
const MAX_FILES = 128;
const MAX_PATH = 240;
const MAX_AGENTS_CHARS = 4000;
const NO_FOLLOW = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const unsafeText = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]|\p{Bidi_Control}/u;
const usage = `Usage: node tools/export-global-context.mjs [--skills-dir DIR] [--agents-md FILE]

Print a {"files": {...}} import bundle to stdout. Defaults to ~/.agents/skills.
Only allowlisted skills are exported. AGENTS.md is included only when supplied.
Hidden files and statechart tests are omitted. Review the bundle before importing.
Run on Linux with /proc mounted. Skill scripts are copied as text, never run.`;

function replaceRequired(text, pattern, replacement, skill) {
  if (!pattern.test(text)) throw new Error(`${skill}/SKILL.md changed; update its export rewrite`);
  return text.replace(pattern, replacement);
}

function adaptSkill(skill, text) {
  if (skill === 'grill-with-docs' || skill === 'statechart') {
    const frontmatter = /^---[ \t]*\r?\n([\s\S]*?)^---[ \t]*\r?$/m.exec(text);
    const flags = frontmatter?.[1].match(/^disable-model-invocation:.*$/gm);
    if (frontmatter?.index !== 0 || flags?.length !== 1 || !/^disable-model-invocation:[ \t]+true$/.test(flags[0].trimEnd())) {
      throw new Error(`${skill}/SKILL.md must retain disable-model-invocation: true`);
    }
  }
  switch (skill) {
    case 'grill-with-docs':
      for (const sibling of ['grilling', 'domain-modeling']) {
        text = replaceRequired(text, new RegExp(`~/.agents/skills/${sibling}/SKILL\\.md`, 'g'), `../${sibling}/SKILL.md`, skill);
      }
      return text;
    case 'orchestration':
      return replaceRequired(text, /^## pi specifics[ \t]*\r?\n[\s\S]*?(?=^## )/m, [
        '## Manolo delegation', '',
        '- `delegate_work` is available only in an owner browser session when delegation is enabled. If it is not available, do the work inline and report any checks you could not run independently.',
        '- Delegate bounded text-only work to an available Blueprint. Use `get_work_result` if work is still pending. A child cannot re-delegate.',
        '- Verify the returned evidence yourself. Never report the result of work that is still pending.', '', '',
      ].join('\n'), skill);
    case 'statechart':
      return replaceRequired(text, /^<skill dir>\/scripts\/statechart(?= )/m, 'sh <skill dir>/scripts/statechart', skill);
    default:
      return text;
  }
}

async function inspect(path, label) {
  const info = await lstat(path);
  if (info.isSymbolicLink()) throw new Error(`Refusing symbolic link: ${label}`);
  return info;
}

// Node has no openat. Anchor children to a live Linux directory descriptor so an
// ancestor renamed or replaced while walking cannot redirect any subsequent open.
async function inDirectory(path, label, run) {
  if (!(await inspect(path, label)).isDirectory()) throw new Error(`Not a directory: ${label}`);
  const handle = await open(path, NO_FOLLOW | constants.O_DIRECTORY);
  try { return await run(`/proc/self/fd/${handle.fd}`); }
  finally { await handle.close(); }
}

function inAbsoluteDirectory(path, run) {
  const parts = path.split(sep).filter(Boolean);
  return inDirectory(sep, sep, async root => {
    const descend = (parent, i) => i === parts.length ? run(parent)
      : inDirectory(join(parent, parts[i]), sep + parts.slice(0, i + 1).join(sep), dir => descend(dir, i + 1));
    return descend(root, 0);
  });
}

async function readText(path, label) {
  const handle = await open(path, NO_FOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error(`${label}: not a regular file`);
    if (info.size > FILE_BYTES) throw new Error(`${label}: exceeds 64 KiB`);
    const buffer = Buffer.alloc(FILE_BYTES + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > FILE_BYTES) throw new Error(`${label}: exceeds 64 KiB`);
    let text;
    try { text = decoder.decode(buffer.subarray(0, offset)); }
    catch { throw new Error(`${label}: expected UTF-8 text`); }
    if (unsafeText.test(text)) throw new Error(`${label}: unsafe text characters`);
    return text;
  } finally { await handle.close(); }
}

async function exportBundle(skillsDir, agentsMd) {
  const files = Object.create(null);
  let count = 0;
  let total = 0;
  function add(path, text) {
    const size = Buffer.byteLength(text);
    if (size > FILE_BYTES) throw new Error(`${path}: exceeds 64 KiB after adaptation`);
    if (++count > MAX_FILES) throw new Error('Bundle exceeds 128 files');
    total += size;
    if (total > BUNDLE_BYTES) throw new Error('Bundle exceeds 256 KiB of text');
    files[path] = text;
  }
  async function walk(dir, prefix, skill) {
    for (const name of (await readdir(dir)).sort()) {
      if (name.startsWith('.') || (skill === 'statechart' && /^(test|tests)$|\.(test|spec)\.[^.]+$/i.test(name))) continue;
      const label = `${prefix}/${name}`;
      if (label.length > MAX_PATH || !/^[a-zA-Z0-9_][a-zA-Z0-9._-]*$/.test(name)) {
        throw new Error(`Unsupported bundle path: ${label}`);
      }
      const path = join(dir, name);
      const info = await inspect(path, label);
      if (info.isDirectory()) await inDirectory(path, label, child => walk(child, label, skill));
      else {
        if (!info.isFile()) throw new Error(`${label}: not a regular file`);
        const text = await readText(path, label);
        add(label, label === `${PREFIX}${skill}/SKILL.md` ? adaptSkill(skill, text) : text);
      }
    }
  }

  if (agentsMd) {
    await inAbsoluteDirectory(dirname(agentsMd), async dir => {
      const path = join(dir, basename(agentsMd));
      if (!(await inspect(path, 'AGENTS.md')).isFile()) throw new Error('AGENTS.md: not a regular file');
      const text = await readText(path, 'AGENTS.md');
      if (text.length > MAX_AGENTS_CHARS) throw new Error('AGENTS.md: exceeds 4,000 characters');
      add('AGENTS.md', text);
    });
  }
  await inAbsoluteDirectory(skillsDir, async root => {
    const installed = new Set(await readdir(root));
    for (const skill of SKILLS) {
      if (!installed.has(skill)) continue;
      const label = `${PREFIX}${skill}`;
      await inDirectory(join(root, skill), label, dir => walk(dir, label, skill));
      if (!(`${label}/SKILL.md` in files)) throw new Error(`Missing ${label}/SKILL.md`);
    }
  });
  if (`${PREFIX}grill-with-docs/SKILL.md` in files) {
    for (const skill of ['grilling', 'domain-modeling']) {
      if (!(`${PREFIX}${skill}/SKILL.md` in files)) throw new Error(`grill-with-docs requires ${skill}`);
    }
  }
  if (!count) throw new Error('No global context files to export');
  return { files };
}

try {
  const { values } = parseArgs({ options: {
    help: { type: 'boolean', short: 'h' },
    'skills-dir': { type: 'string', default: join(homedir(), '.agents', 'skills') },
    'agents-md': { type: 'string' },
  } });
  if (values.help) console.log(usage);
  else {
    if (process.platform !== 'linux') throw new Error('This exporter requires Linux with /proc mounted');
    const agentsMd = values['agents-md'];
    if (!values['skills-dir'] || agentsMd === '') throw new Error('Expected a non-empty source path');
    const bundle = await exportBundle(resolve(values['skills-dir']), agentsMd && resolve(agentsMd));
    console.log(JSON.stringify(bundle, null, 2));
  }
} catch (error) {
  console.error(`export-global-context: ${error.message}`);
  process.exitCode = 1;
}

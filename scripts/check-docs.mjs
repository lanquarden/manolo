import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const pages = new Set(execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--',
  'README.md', 'AGENTS.md', '*/*.md'], { encoding: 'utf8' }).split('\0').filter(Boolean));
const queue = new Set(['docs/README.md']);
const problems = [];
for (const file of queue) {
  if (!pages.has(file)) {
    problems.push(`Missing page: ${file}`);
    continue;
  }
  const doc = readFileSync(file, 'utf8').replace(/^```[\s\S]*?^```/gm, '');
  for (const [, target] of doc.matchAll(/\]\(([^\s)]+)\)/g)) {
    if (/^[a-z]+:/i.test(target)) continue;
    const [path, anchor] = target.split('#');
    const dest = path ? join(dirname(file), decodeURIComponent(path)) : file;
    if (dest.startsWith('../') || !existsSync(dest)) {
      problems.push(`${file}: missing ${target}`);
      continue;
    }
    if (!dest.endsWith('.md')) continue;
    queue.add(dest);
    if (anchor) {
      const headings = [...readFileSync(dest, 'utf8').matchAll(/^#+\s+(.+)$/gm)]
        .map(([, heading]) => heading.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replaceAll(' ', '-'));
      if (!headings.includes(decodeURIComponent(anchor))) problems.push(`${file}: unknown heading ${target}`);
    }
  }
}
for (const page of pages) if (!queue.has(page)) problems.push(`Not linked from docs/README.md: ${page}`);
if (problems.length) {
  console.error(problems.join('\n'));
  process.exitCode = 1;
} else console.log(`Checked links and reachability for ${pages.size} Markdown pages`);

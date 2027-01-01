// A cache miss is not a test result. Only GitHub's immutable integration and
// attempt metadata can justify reusing the complete, unchanged PR validation.
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const repo = 'lanquarden/manolo';
const repoId = 1465677496;
const workflowId = 435967017;
const caller = '.github/workflows/ci.yaml';
const callee = '.github/workflows/_validation.yaml';
// Freeze the workflow definitions and indirection that chooses the suite.
const policy = [caller, callee, 'scripts/ci-integration.mjs', 'scripts/ci-changes.mjs',
  'scripts/check.mjs', 'scripts/orchestration.mjs', 'trial.mjs', 'mise.toml', 'package.json', 'bridge/package.json'];
const required = {
  'validation / host': [
    'Check out integration', 'Verify integration checkout', 'Install pinned tools', 'Cache npm downloads',
    'Install root dependencies', 'Install media tools', 'Install status broker dependencies',
    'Test WhatsApp bridge', 'Test Discord agent', 'Test Kurowire lifecycle', 'Test personal DM',
    'Test personal DM worker loss', 'Run repository checks',
  ],
  'validation / images': [
    'Check out integration', 'Verify integration checkout', 'Install pinned tools', 'Install root dependencies',
    'Check independent runtime images',
  ],
  check: ['Require complete validation'],
};
const skipped = ['evidence', 'publish', 'capabilities'];
const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value) && !/^0+$/.test(value);
const id = value => Number.isSafeInteger(value) && value > 0;
const sameRepo = value => value?.id === repoId && value.full_name === repo;
const success = value => value?.status === 'completed' && value.conclusion === 'success';
const parents = (commit, expected) => Array.isArray(commit.parents) && commit.parents.length === expected.length &&
  expected.every((value, i) => commit.parents[i]?.sha === value);

// The Actions association may omit PRs or use abbreviated repository objects.
// A populated association must not contradict the independently fetched PR.
function associationsMatch(associations, pr) {
  if (!Array.isArray(associations)) return false;
  if (associations.length === 0) return true;
  const [linked] = associations;
  const agrees = (value, expected, key) => !Object.hasOwn(value, key) || value[key] === expected[key];
  const sideMatches = (side, expected) => side && typeof side === 'object' && !Array.isArray(side) &&
    ['sha', 'ref'].every(key => agrees(side, expected, key)) &&
    (!Object.hasOwn(side, 'repo') || (side.repo && typeof side.repo === 'object' && !Array.isArray(side.repo) &&
      ['id', 'full_name', 'name', 'url'].every(key => agrees(side.repo, expected.repo, key))));
  return associations.length === 1 && linked?.number === pr.number && agrees(linked, pr, 'id') &&
    ['head', 'base'].every(key => !Object.hasOwn(linked, key) || sideMatches(linked[key], pr[key]));
}

function runMatches(run, runId, pr) {
  return run?.id === runId && run.run_attempt === 1 && run.event === 'pull_request' &&
    run.head_sha === pr.head.sha && run.head_branch === pr.head.ref && run.path === caller &&
    run.workflow_id === workflowId && id(run.check_suite_id) && sameRepo(run.repository) &&
    sameRepo(run.head_repository) && success(run) && associationsMatch(run.pull_requests, pr);
}

function mergedPrMatches(pr, number, before, after) {
  const head = pr?.head?.sha;
  return pr?.number === number && id(pr.id) && pr.state === 'closed' && pr.merged === true &&
    pr.merge_commit_sha === after && sameRepo(pr.base?.repo) && pr.base.ref === 'main' &&
    pr.base.sha === before && sameRepo(pr.head?.repo) && sha(head) && head !== before && head !== after &&
    typeof pr.head.ref === 'string' && pr.head.ref.length > 0;
}

function uniquePrNumber(pulls) {
  return Array.isArray(pulls) && pulls.length === 1 && id(pulls[0]?.number) ? pulls[0].number : null;
}

function uniqueRun(candidates) {
  return candidates?.total_count === 1 && Array.isArray(candidates.workflow_runs) &&
    candidates.workflow_runs.length === 1 ? candidates.workflow_runs[0] : null;
}

function integration(run, number) {
  const entries = run.referenced_workflows;
  const entry = entries?.[0];
  return Array.isArray(entries) && entries.length === 1 && sha(entry?.sha) &&
    entry.ref === `refs/pull/${number}/merge` && entry.path === `${repo}/${callee}@${entry.sha}` ? entry.sha : null;
}

function jobsMatch(page, runId, head) {
  const jobs = page.jobs;
  const names = [...Object.keys(required), ...skipped];
  if (!Array.isArray(jobs) || page.total_count !== names.length || jobs.length !== names.length ||
      new Set(jobs.map(job => job.id)).size !== jobs.length) return false;
  return names.every(name => {
    const matching = jobs.filter(job => job.name === name);
    if (matching.length !== 1) return false;
    const [job] = matching;
    if (!id(job.id) || job.run_id !== runId || job.run_attempt !== 1 || job.head_sha !== head ||
        job.status !== 'completed' || !Array.isArray(job.steps)) return false;
    if (skipped.includes(name)) return job.conclusion === 'skipped' && job.steps.length === 0;
    if (!success(job) || !job.steps.every(step => step?.status === 'completed' &&
        ['success', 'skipped'].includes(step.conclusion))) return false;
    return required[name].every(step => {
      const matches = job.steps.filter(item => item.name === step);
      return matches.length === 1 && success(matches[0]);
    });
  });
}

function blobs(tree, commit) {
  if (tree?.truncated !== false || tree.sha !== commit.tree.sha || !Array.isArray(tree.tree)) return null;
  const result = [];
  for (const path of policy) {
    const matches = tree.tree.filter(item => item.path === path);
    if (matches.length !== 1 || matches[0].type !== 'blob' || matches[0].mode !== '100644' || !sha(matches[0].sha)) return null;
    result.push(matches[0].sha);
  }
  return result.join(' ');
}

// get is the canonical repository's GitHub REST API, not data from a PR checkout,
// job outputs, logs, status contexts, caches, or uploaded artifacts.
export async function proveReuse({ event, eventName, ref, refProtected, after, localHead, attempt, get }) {
  try {
    const before = event?.before;
    if (eventName !== 'push' || ref !== 'refs/heads/main' || refProtected !== 'true' || attempt !== '1' ||
        event?.ref !== ref || !sameRepo(event.repository) || event.after !== after ||
        event.forced !== false || event.created !== false || event.deleted !== false ||
        !sha(before) || !sha(after) || localHead !== before || before === after) return false;
    const protectedTip = async () => {
      const branch = await get('/branches/main');
      return branch.name === 'main' && branch.protected === true && branch.commit?.sha === after;
    };
    if (!await protectedTip()) return false;
    const [base, final, pulls] = await Promise.all([
      get(`/git/commits/${before}`), get(`/git/commits/${after}`), get(`/commits/${after}/pulls?per_page=100`),
    ]);
    // Only the usual single-commit squash integration; direct/multi-commit and
    // stale pushes get full tests. The association list is not proof of a merge.
    const number = uniquePrNumber(pulls);
    if (base.sha !== before || final.sha !== after || !parents(final, [before]) ||
        !sha(base.tree?.sha) || !sha(final.tree?.sha) || !number) return false;
    const prPath = `/pulls/${number}`;
    const pr = await get(prPath);
    if (!mergedPrMatches(pr, number, before, after) || !associationsMatch(pulls, pr) ||
        (Object.hasOwn(pulls[0], 'merge_commit_sha') && pulls[0].merge_commit_sha !== after)) return false;
    const head = pr.head.sha;
    const listing = `/actions/workflows/${workflowId}/runs?event=pull_request&head_sha=${head}&per_page=100`;
    const listed = uniqueRun(await get(listing));
    const runId = listed?.id;
    if (!id(runId) || !runMatches(listed, runId, pr)) return false;
    const runPath = `/actions/runs/${runId}`;
    const attemptPath = `${runPath}/attempts/1`;
    const [run, runAttempt] = await Promise.all([get(runPath), get(attemptPath)]);
    const merge = integration(runAttempt, number);
    const suite = run?.check_suite_id;
    const matches = (entry, expectedPr) => runMatches(entry, runId, expectedPr) &&
      integration(entry, number) === merge && entry.check_suite_id === suite;
    if (!merge || ![listed, run, runAttempt].every(entry => matches(entry, pr))) return false;
    const merged = await get(`/git/commits/${merge}`);
    if (merged.sha !== merge || !parents(merged, [before, head]) || merged.tree?.sha !== final.tree.sha) return false;
    const [baseTree, finalTree, jobs] = await Promise.all([
      get(`/git/trees/${base.tree.sha}?recursive=1`), get(`/git/trees/${final.tree.sha}?recursive=1`),
      get(`${runPath}/attempts/1/jobs?per_page=100`),
    ]);
    // M and the final commit share one exact tree, including both workflow blobs
    // and this policy. Compare against previous protected main before trusting it.
    const trusted = blobs(baseTree, base);
    if (!trusted || trusted !== blobs(finalTree, final) || !jobsMatch(jobs, runId, head)) return false;
    // Refresh all mutable selectors after validating the immutable commit and jobs.
    const [currentListing, current, currentAttempt, currentPulls, currentPr] = await Promise.all([
      get(listing), get(runPath), get(attemptPath), get(`/commits/${after}/pulls?per_page=100`), get(prPath),
    ]);
    return uniquePrNumber(currentPulls) === number && mergedPrMatches(currentPr, number, before, after) &&
      associationsMatch(currentPulls, currentPr) &&
      (!Object.hasOwn(currentPulls[0], 'merge_commit_sha') || currentPulls[0].merge_commit_sha === after) &&
      currentPr.id === pr.id && currentPr.head.sha === head && currentPr.head.ref === pr.head.ref &&
      [uniqueRun(currentListing), current, currentAttempt].every(entry => matches(entry, currentPr)) &&
      await protectedTip();
  } catch {
    return false;
  }
}

function api(token) {
  return async path => {
    const response = await fetch(`https://api.github.com/repos/${repo}${path}`, {
      redirect: 'error', signal: AbortSignal.timeout(8000), headers: {
        authorization: `Bearer ${token}`, accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
      },
    });
    if (!response.ok || /rel="next"/.test(response.headers.get('link') ?? '')) throw new Error('incomplete metadata');
    return response.json();
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  let reuse = false;
  try {
    if (env.GH_TOKEN && env.GITHUB_SERVER_URL === 'https://github.com' && env.GITHUB_REPOSITORY === repo) {
      reuse = await proveReuse({
        event: JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')), eventName: env.GITHUB_EVENT_NAME,
        ref: env.GITHUB_REF, refProtected: env.GITHUB_REF_PROTECTED, after: env.GITHUB_SHA,
        localHead: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
        attempt: env.GITHUB_RUN_ATTEMPT, get: api(env.GH_TOKEN),
      });
    }
  } catch { /* No PR metadata or token is printed. */ }
  if (reuse) appendFileSync(env.GITHUB_OUTPUT, 'reuse=true\n');
  console.log(reuse ? 'Exact prior integration validation accepted.' : 'No exact prior validation; run full checks.');
}

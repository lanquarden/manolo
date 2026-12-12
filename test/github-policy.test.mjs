import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  GITHUB_OPERATING_POLICY, githubRepository, validateGitHubDestination, validateHandoffRemote,
  validatePullRequestEvidence,
} from '../src/github-policy.mjs';

test('owned repositories and local handoff remotes are allowed; third-party GitHub handoffs are refused', () => {
  assert.equal(githubRepository('https://github.com/lanquarden/manolo.git').owner, 'lanquarden');
  assert.equal(githubRepository('git@github.com:manolo-mistalibio/manolo.git').repo, 'manolo');
  assert.equal(githubRepository('https://github.com/lanquarden/manolo.git').owned, true);
  assert.equal(githubRepository('https://github.com/someone/fork.git').owned, false);
  assert.equal(githubRepository('/srv/git/sample.git'), undefined);

  assert.deepEqual(validateHandoffRemote('/srv/git/sample.git'), { kind: 'local', remote: '/srv/git/sample.git' });
  assert.equal(validateHandoffRemote('https://github.com/lanquarden/manolo.git').owned, true);
  assert.throws(() => validateHandoffRemote('https://github.com/someone/fork.git'), /not an owned account/);
  assert.throws(() => validateHandoffRemote('https://gitlab.com/lanquarden/manolo.git'), /GitHub/);

  assert.deepEqual(validateGitHubDestination({ owner: 'manolo-mistalibio' }), { owner: 'manolo-mistalibio', owned: true });
  assert.throws(() => validateGitHubDestination({ owner: 'someone' }), /explicit owner request/);
  assert.deepEqual(validateGitHubDestination({ owner: 'someone', explicitlyRequested: true }), { owner: 'someone', owned: false });
  assert.match(GITHUB_OPERATING_POLICY, /never push to main/i);
  assert.match(GITHUB_OPERATING_POLICY, /not a sandbox/);
});

// The merge permission is instruction text, so this test checks the wording a child receives: one scoped grant, its
// gates, and the unchanged default. It cannot prove a model reads the live pull request before merging.
test('the merge exception is one scoped grant for a Task\'s own green first-party pull request', () => {
  const [base, exception, ...rest] = GITHUB_OPERATING_POLICY.split('\n\n');
  assert.deepEqual(rest, []);
  // The default rule is untouched: merging still needs the owner's explicit ask, and only this exception supplies one.
  assert.match(base, /Never push to main, merge, or deploy unless the owner explicitly asks/);
  assert.doesNotMatch(base, /merge exception/i);
  assert.ok(exception.startsWith('Merge exception (owner standing instruction): a standalone implementation Task whose repository is lanquarden/manolo may squash-merge its own pull request into lanquarden/manolo:main'),
    'the grant is scoped to the first-party repository and the Task\'s own pull request');
  for (const gate of [
    /from its handed-off task\/<task id> branch/,
    /live head must still be exactly the handed-off commit/,
    /non-draft and mergeable with no conflict/,
    /required Tests plus every check that applies to the change must be green/,
    /missing, pending or failing check is not green/,
    /job skipped because an expected event does not run it is fine/,
    /If main moved since handoff, integrate it and re-verify before merging/,
    /--squash --match-head-commit <commit>/,
    /never with an admin override/,
    /never delete the Task branch/,
    /do not retry an interrupted write/,
  ]) {
    assert.match(exception, gate);
  }
  // Holds and permissions the child is under win over the grant, so it can never merge through a stop request.
  assert.match(exception, /per-Task stop-at-PR, a pending separate review, requested changes, a draft, a conflict, another active hold,\s+or a permission that disallows merging takes precedence/);
  // The grant is bounded by what it excludes, not left to be read as a general merge right.
  assert.match(exception, /covers no other repository, deployment, direct push to main, release promotion or review Task/);
  assert.match(exception, /never authorises merging someone else's work/);
  assert.equal(GITHUB_OPERATING_POLICY.match(/may squash-merge/g).length, 1);
});

test('pull-request evidence is structural, canonical, and bound to one commit and destination', () => {
  const commit = 'a'.repeat(40);
  const other = 'b'.repeat(40);
  assert.deepEqual(
    validatePullRequestEvidence({ url: 'https://github.com/lanquarden/manolo/pull/7', commit, expectedCommit: commit }),
    { url: 'https://github.com/lanquarden/manolo/pull/7', owner: 'lanquarden', repo: 'manolo', number: 7, commit },
  );
  // Destination binding is case-insensitive but exact on owner/repository.
  assert.ok(validatePullRequestEvidence({
    url: 'https://github.com/Manolo-Mistalibio/Manolo/pull/1', commit,
    destination: { owner: 'manolo-mistalibio', repo: 'manolo' },
  }));
  // A URL that only looks like a pull request after URL normalization is refused, not accepted as canonical.
  for (const url of [
    'https://github.com/./../pull/1',
    'https://github.com/lanquarden/../pull/1',
    'https://github.com/lanquarden/manolo/pull/1/',
    'https://github.com//lanquarden/manolo/pull/1',
    'https://github.com/lanquarden/manolo.git/pull/1',
    'http://github.com/lanquarden/manolo/pull/1',
    'https://github.com/lanquarden/manolo/pull/0',
    'https://github.com/lanquarden/manolo/pull/1?diff=split',
    'https://github.com/lanquarden/manolo/pull/1#discussion',
  ]) {
    assert.throws(() => validatePullRequestEvidence({ url, commit }), /pull-request URL|Pull-request|repository/);
  }
  assert.throws(() => validatePullRequestEvidence({ url: 'https://github.com/lanquarden/manolo/pull/1', commit: other, expectedCommit: commit }),
    /accepted Task commit/);
  assert.throws(() => validatePullRequestEvidence({ url: 'https://github.com/lanquarden/other/pull/1', commit,
    destination: { owner: 'lanquarden', repo: 'manolo' } }), /must target lanquarden\/manolo/);
  assert.throws(() => validatePullRequestEvidence({ url: 'https://github.com/lanquarden/manolo/pull/1', commit: 'not-a-sha' }),
    /accepted commit/);

  // A structural failure carries a stable code beside the unchanged sentence, so the finish boundary can name the fault
  // without forwarding a sentence that names the destination's owner or repository.
  const codeOf = run => { try { run(); } catch (error) { return error.code; } };
  assert.equal(codeOf(() => validatePullRequestEvidence({ commit })), 'pull_request_url_required');
  assert.equal(codeOf(() => validatePullRequestEvidence({ url: `https://github.com/lanquarden/manolo/pull/1${' '.repeat(2040)}`, commit })),
    'pull_request_url_required');
  assert.equal(codeOf(() => validatePullRequestEvidence({ url: 'https://github.com/./../pull/1', commit })), 'pull_request_url_shape');
  assert.equal(codeOf(() => validatePullRequestEvidence({ url: 'https://github.com/lanquarden/manolo/pull/1', commit: 'not-a-sha' })),
    'pull_request_commit_required');
  assert.equal(codeOf(() => validatePullRequestEvidence({ url: 'https://github.com/lanquarden/manolo/pull/1', commit: other, expectedCommit: commit })),
    'pull_request_commit_mismatch');
  assert.equal(codeOf(() => validatePullRequestEvidence({ url: 'https://github.com/lanquarden/other/pull/1', commit,
    destination: { owner: 'lanquarden', repo: 'manolo' } })), 'pull_request_destination_mismatch');
});

// Trusted GitHub operating policy. The app has shell access, not a GitHub credential broker, so this module cannot
// enforce what `git` or `gh` does from a shell. It encodes the policy the model is told, and validates the structured
// remote destinations this service itself uses (a Task handoff). A shell command remains the shell's responsibility.
//
// The one merge permission below is instruction text as well: nothing here (or elsewhere in this service) merges a pull
// request, watches CI, or holds a GitHub credential, so the gates are what the child is told to check against the live
// state it reads, not a state machine this process runs.

export const OWNED_GITHUB_ACCOUNTS = new Set(['lanquarden', 'manolo-mistalibio']);

export const GITHUB_OPERATING_POLICY =
  'GitHub policy: lanquarden (personal) and manolo-mistalibio (agent) are owned accounts. You may fork a third-party repository and push scoped task branches to a configured owned fork, regardless of the upstream owner. Issues and pull requests to those two owners are allowed by default; a third-party destination requires an explicit request and an owned fork as the source is not permission. Never push to main, merge, or deploy unless the owner explicitly asks. This pod has shell-level GitHub access, so this policy is instruction and structured-remote validation, not a sandbox.' +
  // The owner's standing instruction asks for exactly one merge exception, and this is where it is recorded: every Task
  // child receives it, and its gates are checked against the live pull request the child reads, never assumed green.
  '\n\nMerge exception (owner standing instruction): a standalone implementation Task whose repository is lanquarden/manolo may squash-merge its own pull request into lanquarden/manolo:main once every gate here holds. The pull request must be that Task\'s own, from its handed-off task/<task id> branch; its live head must still be exactly the handed-off commit; it must be non-draft and mergeable with no conflict; and required Tests plus every check that applies to the change must be green - a missing, pending or failing check is not green, while a job skipped because an expected event does not run it is fine. If main moved since handoff, integrate it and re-verify before merging. Merge only with the head pinned to that commit (gh pr merge --squash --match-head-commit <commit>), never with an admin override, and never delete the Task branch: the read-only finish check must still find it at exactly that commit. If a gate fails, the merge is refused, or the outcome is uncertain, report it and leave the branch; do not retry an interrupted write. An explicit per-Task stop-at-PR, a pending separate review, requested changes, a draft, a conflict, another active hold, or a permission that disallows merging takes precedence. This exception covers no other repository, deployment, direct push to main, release promotion or review Task, and it never authorises merging someone else\'s work or pulling other changes into main.';

const GITHUB = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/;
const LOCAL = /^(?:\/|file:\/\/)/;
const PULL_REQUEST = /^https:\/\/github\.com\/([A-Za-z0-9_-][A-Za-z0-9._-]*)\/([A-Za-z0-9_-][A-Za-z0-9._-]*)\/pull\/([1-9][0-9]{0,9})$/;

// A structural refusal carries a stable code beside its sentence. The accepted shapes and the sentences are unchanged -
// the code is what a caller (the finish tool) reads to report the fault without forwarding a sentence that names another
// owner's repository or the destination this Task was configured for.
const evidenceError = (code, message) => Object.assign(new Error(message), { code });

/**
 * Structural pull-request evidence: one canonical `https://github.com/<owner>/<repository>/pull/<number>` URL bound to
 * the accepted Task commit. This is not a live GitHub check - no request is made - but it is strict about the shape:
 * `new URL` normalizes `.` and `..` segments, so a URL such as `https://github.com/./../pull/1` must be refused rather
 * than accepted as something that only looks like a pull request after normalization. When the Task's repository has a
 * known GitHub destination, the URL must name exactly that owner/repository, so evidence from another repository cannot
 * stand in for this Task's handoff.
 */
export function validatePullRequestEvidence({ url, commit, expectedCommit, destination } = {}) {
  if (typeof url !== 'string' || url.length > 2048) throw evidenceError('pull_request_url_required', 'A pull-request URL is required.');
  const match = PULL_REQUEST.exec(url);
  if (!match) throw evidenceError('pull_request_url_shape', 'A pull-request URL must be https://github.com/<owner>/<repository>/pull/<number>.');
  let parsed;
  try { parsed = new URL(url); } catch { throw evidenceError('pull_request_url_shape', 'A pull-request URL must be a valid URL.'); }
  const [, owner, repo, number] = match;
  // A canonical pull-request URL has the bare repository name: `.git`, a dot segment, or a trailing dot is a different
  // string that only normalization would hide.
  if (owner === '.' || owner === '..' || repo === '.' || repo === '..' || owner.includes('..') || repo.includes('..') ||
      repo.endsWith('.git') || repo.endsWith('.') || owner.endsWith('.') ||
      parsed.origin !== 'https://github.com' || parsed.pathname !== `/${owner}/${repo}/pull/${number}` ||
      parsed.search !== '' || parsed.hash !== '' || parsed.href !== url) {
    throw evidenceError('pull_request_url_shape', 'A pull-request URL must be exactly https://github.com/<owner>/<repository>/pull/<number>.');
  }
  if (typeof commit !== 'string' || !/^[0-9a-f]{40,64}$/.test(commit)) {
    throw evidenceError('pull_request_commit_required', 'Pull-request evidence must name the accepted commit.');
  }
  if (expectedCommit !== undefined && commit !== expectedCommit) {
    throw evidenceError('pull_request_commit_mismatch', 'Pull-request evidence must name the accepted Task commit.');
  }
  if (destination !== undefined) {
    if (destination.owner.toLowerCase() !== owner.toLowerCase() || destination.repo.toLowerCase() !== repo.toLowerCase()) {
      throw evidenceError('pull_request_destination_mismatch', `The pull request must target ${destination.owner}/${destination.repo}.`);
    }
  }
  return { url, owner, repo, number: Number(number), commit };
}

export function githubRepository(remote) {
  if (typeof remote !== 'string') return undefined;
  const match = GITHUB.exec(remote);
  if (!match) return undefined;
  const [, owner, repo] = match;
  if (owner === '.' || owner === '..' || repo === '.' || repo === '..') return undefined;
  return { owner, repo, owned: OWNED_GITHUB_ACCOUNTS.has(owner) };
}

/**
 * A Task handoff may only target an owned account (or a local, operator-managed fixture remote). The source remote is
 * unconstrained: forking a third-party repository is allowed. The branch name is checked separately by the Task Git
 * layer, always `task/<task id>`.
 */
export function validateHandoffRemote(remote) {
  if (typeof remote !== 'string' || remote.length === 0) throw new Error('A handoff remote must be a remote or path.');
  if (LOCAL.test(remote)) return { kind: 'local', remote };
  const repository = githubRepository(remote);
  if (!repository) throw new Error('A handoff remote must be a local path or a GitHub owner/repository remote.');
  if (!repository.owned) {
    throw new Error(`GitHub handoff destination ${repository.owner}/${repository.repo} is not an owned account.`);
  }
  return { kind: 'github', ...repository, remote };
}

/**
 * For a future structured issue/PR operation. Owned destinations need no extra grant; a third-party destination needs
 * the owner's explicit request. A pull request whose source is an owned fork does not grant that by itself.
 */
export function validateGitHubDestination({ owner, explicitlyRequested = false }) {
  if (typeof owner !== 'string' || !/^[A-Za-z0-9_.-]+$/.test(owner)) throw new Error('Invalid GitHub owner.');
  if (OWNED_GITHUB_ACCOUNTS.has(owner)) return { owner, owned: true };
  if (!explicitlyRequested) throw new Error(`GitHub destination ${owner} is third-party and needs an explicit owner request.`);
  return { owner, owned: false };
}

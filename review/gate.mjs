// Pure E3 gate rules. No I/O, clock, model, merge or deploy authority.
// Mirrors the legacy review contract: closed verdicts, exact commit/base binding,
// fail-closed on missing verdict, drift, failed validation, revoked access, lost
// execution and cancellation. Known transitions cost zero model calls.

export const VERDICTS = Object.freeze(['go', 'go_with_nits', 'no_go']);
export const REVIEW_VERDICT_UNSTATED = 'unstated';
export const ACCEPTED_VERDICTS = Object.freeze(['go', 'go_with_nits']);
export const COMMIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
export const AUTHORITY = Object.freeze({ merge: false, deploy: false });

export function normalizeVerdict(value) {
  return typeof value === 'string' && VERDICTS.includes(value) ? value : REVIEW_VERDICT_UNSTATED;
}

export function isCommitSha(value) {
  return typeof value === 'string' && COMMIT_SHA.test(value);
}

function check(name, ok, code) {
  return ok ? { name, ok: true, status: 'pass' } : { name, ok: false, status: 'fail', code };
}

function targetChecks(snapshot) {
  const checks = [];
  const expectedBase = typeof snapshot.expectedBase === 'string' ? snapshot.expectedBase : '';
  const expectedCommit = typeof snapshot.expectedCommit === 'string' ? snapshot.expectedCommit : '';
  const observedBase = typeof snapshot.observedBase === 'string' ? snapshot.observedBase : '';
  const observedCommit = typeof snapshot.observedCommit === 'string' ? snapshot.observedCommit : '';

  checks.push(check('binding_valid',
    isCommitSha(expectedBase) && isCommitSha(expectedCommit) && expectedBase !== expectedCommit,
    'invalid_binding'));
  checks.push(check('clean', snapshot.clean === true, 'dirty_worktree'));
  checks.push(check('commit_bind', observedCommit === expectedCommit && expectedCommit !== '',
    observedCommit && observedCommit !== expectedCommit ? 'commit_drift' : 'missing_commit'));
  checks.push(check('base_bind', observedBase === expectedBase && expectedBase !== '',
    observedBase && observedBase !== expectedBase ? 'base_drift' : 'missing_base'));
  checks.push(check('ancestry', snapshot.baseAncestor === true, 'base_not_ancestor'));
  return checks.concat(controlChecks(snapshot));
}

function controlChecks(snapshot) {
  const checks = [];
  checks.push(check('access', snapshot.accessGranted === true, 'access_revoked'));
  checks.push(check('execution', snapshot.executionLost !== true, 'execution_lost'));
  checks.push(check('cancellation', snapshot.cancelled !== true, 'cancelled'));
  return checks;
}

function nextAction(failing) {
  const codes = new Set(failing.map(f => f.code));
  if (codes.has('cancelled')) return 'stop_cancelled';
  if (codes.has('access_revoked')) return 'restore_access';
  if (codes.has('execution_lost')) return 'reconcile_execution';
  if (codes.has('invalid_binding')) return 'bind_exact_commit_base';
  if (codes.has('dirty_worktree')) return 'clean_or_commit_worktree';
  if (codes.has('commit_drift') || codes.has('base_drift') || codes.has('review_binding_drift') || codes.has('base_not_ancestor')) {
    return 'rebind_review_to_exact_commit_and_base';
  }
  if (codes.has('missing_commit') || codes.has('missing_base')) {
    return 'bind_exact_commit_base';
  }
  if (codes.has('validation_failed')) return 'fix_validation';
  if (codes.has('review_missing') || codes.has('unstated_verdict') || codes.has('review_mismatch')) {
    return 'run_independent_review';
  }
  if (codes.has('verdict_rejected') || codes.has('verdict_no_go')) return 'address_review_findings';
  return 'reconcile_and_retry';
}

export function failingSummary(failing) {
  return failing.length === 0 ? 'none' : failing.map(f => `${f.name}:${f.code}`).join(';');
}

export function formatChecks(gate) {
  return gate.checks.map(c => c.ok ? `${c.name}:pass` : `${c.name}:fail:${c.code}`).join(';');
}

function finish(checks, verdict, transition) {
  const failing = checks.filter(c => !c.ok).map(c => ({ name: c.name, code: c.code }));
  return Object.freeze({
    allowed: failing.length === 0,
    verdict,
    checks,
    failingChecks: failing,
    nextAllowedAction: failing.length ? nextAction(failing) : {
      controls: 'inspect_target', target: 'validate', validation: 'run_independent_review', draft: 'human_review_local_draft',
    }[transition],
    transition,
    knownTransition: true,
    modelCalls: 0,
    authority: AUTHORITY,
  });
}

// A denied run must not touch the worktree or claim its binding was checked.
export function evaluateControlGate(snapshot = {}) {
  return finish(controlChecks(snapshot), REVIEW_VERDICT_UNSTATED, 'controls');
}

// Gate before validation. No review verdict exists yet.
export function evaluateTargetGate(snapshot = {}) {
  const checks = targetChecks(snapshot);
  const verdict = normalizeVerdict(snapshot.review?.verdict);
  return finish(checks, verdict, 'target');
}

// Gate after validation: target facts plus validation must pass before review is dispatched.
export function evaluateValidationGate(snapshot = {}) {
  const checks = targetChecks(snapshot);
  checks.push(check('validation', snapshot.validation?.ok === true, snapshot.validation?.code || 'validation_failed'));
  return finish(checks, REVIEW_VERDICT_UNSTATED, 'validation');
}

// Full progression gate: target + validation + exact review binding + verdict + no post-review drift.
export function evaluateProgressionGate(snapshot = {}) {
  const checks = targetChecks(snapshot);
  checks.push(check('validation', snapshot.validation?.ok === true, snapshot.validation?.code || 'validation_failed'));

  const review = snapshot.review;
  const hasReview = review && typeof review === 'object';
  const reviewedBase = hasReview && typeof review.base === 'string' ? review.base : '';
  const reviewedCommit = hasReview && typeof review.commit === 'string' ? review.commit : '';
  const reviewedHead = hasReview && typeof review.head === 'string' ? review.head : '';
  const expectedBase = typeof snapshot.expectedBase === 'string' ? snapshot.expectedBase : '';
  const expectedCommit = typeof snapshot.expectedCommit === 'string' ? snapshot.expectedCommit : '';

  checks.push(check('review_present', hasReview, 'review_missing'));
  checks.push(check('review_binding_base', reviewedBase === expectedBase && expectedBase !== '',
    reviewedBase && reviewedBase !== expectedBase ? 'review_binding_drift' : 'review_missing'));
  checks.push(check('review_binding_commit',
    reviewedCommit === expectedCommit && reviewedHead === expectedCommit && expectedCommit !== '',
    (reviewedCommit || reviewedHead) && (reviewedCommit !== expectedCommit || reviewedHead !== expectedCommit)
      ? 'review_binding_drift' : 'review_missing'));
  checks.push(check('review_read_only', hasReview && review.readOnly === true, 'review_not_read_only'));

  const expectedDiff = snapshot.diffSha256;
  const reviewDiff = hasReview && typeof review.diffSha256 === 'string' ? review.diffSha256 : '';
  checks.push(check('review_diff',
    typeof expectedDiff === 'string' && expectedDiff.length > 0 && reviewDiff === expectedDiff,
    'review_mismatch'));

  const verdict = normalizeVerdict(review?.verdict);
  const verdictOk = ACCEPTED_VERDICTS.includes(verdict);
  let verdictCode = 'ok';
  if (!verdictOk) {
    verdictCode = verdict === 'no_go' ? 'verdict_no_go' : 'unstated_verdict';
  }
  checks.push(check('verdict', verdictOk, verdictCode));

  const effectiveVerdict = checks.some(c =>
    ['binding_valid', 'commit_bind', 'base_bind', 'ancestry', 'review_present', 'review_binding_base',
      'review_binding_commit', 'review_read_only', 'review_diff'].includes(c.name) && !c.ok)
    ? REVIEW_VERDICT_UNSTATED
    : verdict;

  return finish(checks, effectiveVerdict, 'draft');
}

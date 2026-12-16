import { open } from 'node:fs/promises';
import { calculateCost } from '@earendil-works/pi-ai';
import { labels } from './labels.mjs';
import { composition } from './observer.mjs';

// Pin the evaluation tariff so later catalog changes cannot silently reprice an archived run.
export const rates = { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0 };
import { MAX_INBOX_BODY_BYTES } from '../../src/inbox-body.mjs';

const failureReasons = ['schema', 'out-of-set', 'cancelled', 'no-model', 'timeout', 'provider', 'incomplete'];

function check(valid) {
  if (!valid) throw new TypeError('Invalid shadow evidence');
}

function tokens(usage, additionalUsd) {
  if (usage === null) {
    check(additionalUsd === null);
    return 'unknown';
  }
  check(usage && typeof usage === 'object' && !Array.isArray(usage));
  const { input, output, cacheRead, cacheWrite, totalTokens } = usage;
  check([input, output, cacheRead, cacheWrite, totalTokens].every(n => Number.isSafeInteger(n) && n >= 0));
  check(totalTokens > 0 && totalTokens === input + output + cacheRead + cacheWrite);
  const estimate = calculateCost({ cost: rates }, { input, output, cacheRead, cacheWrite, cost: {} }).total;
  check(additionalUsd === (estimate > 0 ? estimate : null));
  return `${totalTokens} total (${input} input, ${output} output, ${cacheRead} cache read, ${cacheWrite} cache write)`;
}

function observation(row, seen, summaries) {
  check(row && typeof row === 'object' && !Array.isArray(row));
  const { scenario, caller, options, label, servedFingerprint, outcome, value, reason, latencyMs, usage, additionalUsd } = row;
  check(Number.isInteger(scenario) && scenario >= 1 && scenario <= 24 && !seen.has(scenario));
  seen.add(scenario);
  check(row.contract === 'suggest-blueprint' && row.version === 1 && row.timeoutMs === 30000);
  check(row.source === 'opencode-go' && row.model === 'deepseek-v4.1-flash');
  check(typeof servedFingerprint === 'string' && /^[a-f0-9]{64}$/.test(servedFingerprint));
  check(caller === (scenario % 2 ? 'author' : 'reader'));
  const expected = labels[Math.floor((scenario - 1) / 2)];
  const { fingerprint, question } = composition(caller, expected.input);
  check(label === expected[caller] && servedFingerprint === fingerprint.id);
  const allowed = question.options;
  check(Array.isArray(options) && options.length === allowed.length && allowed.every((id, i) => options[i] === id));
  check(label === null || allowed.includes(label));
  const answered = outcome === 'answered';
  check((answered && reason === 'choice' && allowed.includes(value)) ||
    (outcome === 'abstained' && reason === 'explicit' && value === 'abstain') ||
    (outcome === 'failed' && failureReasons.includes(reason) && value === 'abstain'));
  check(Number.isFinite(latencyMs) && latencyMs >= 0);
  check(additionalUsd === null || (Number.isFinite(additionalUsd) && additionalUsd >= 0));

  const stats = summaries[caller] ??= {
    total: 0, answered: 0, abstained: 0, failed: 0, defaultCorrect: 0, suggestionOrDefaultCorrect: 0,
  };
  stats.total++;
  stats[outcome]++;
  stats.defaultCorrect += Number(label === null);
  stats.suggestionOrDefaultCorrect += Number((answered ? value : null) === label);

  return [
    `## Scenario ${scenario} (${caller})`, '',
    `- Options: ${allowed.join(', ')}`,
    `- Label: ${label ?? 'default'}`,
    `- Served fingerprint: \`${servedFingerprint}\``,
    `- Observation: ${outcome}; value: ${value}; reason: ${reason}`,
    `- Latency: ${latencyMs} ms`,
    `- Tokens: ${tokens(usage, additionalUsd)}`,
    `- Catalog USD: ${additionalUsd ?? 'unknown'}`,
  ].join('\n');
}

// A projection of one synthetic run, never an execution lookup or a provider transcript.
export function renderEvidence(report) {
  check(report?.kind === 'live-synthetic' && report.decision === 'no-go');
  const { evidence } = report;
  check(Array.isArray(evidence) && evidence.length === labels.length * 2);
  const summaries = {};
  const seen = new Set();
  const rows = [];
  for (let i = 0; i < evidence.length; i++) rows.push(observation(evidence[i], seen, summaries));
  const summary = Object.entries(summaries).map(([caller, s]) =>
    `- ${caller}: ${s.answered} answered, ${s.abstained} abstained, ${s.failed} failed; ` +
    `default correct ${s.defaultCorrect}/${s.total}; suggestion or default correct ${s.suggestionOrDefaultCorrect}/${s.total}.`);
  const markdown = [
    '# Shadow pilot #105: no-go',
    'Synthetic inputs; live DeepSeek (deepseek-v4.1-flash) via opencode-go. No production association or approval.',
    'Contract: suggest-blueprint v1. Timeout: 30000 ms. Catalog USD is an estimate, not an invoice.',
    'A default label means keep the existing default. Abstentions and failures fall back to that default.',
    summary.join('\n'), ...rows,
  ].join('\n\n');
  check(Buffer.byteLength(markdown) <= MAX_INBOX_BODY_BYTES);
  return markdown;
}

export async function writeEvidence(path, report) {
  const markdown = renderEvidence(report);
  const file = await open(path, 'wx', 0o400);
  try {
    await file.writeFile(markdown, 'utf8');
    await file.chmod(0o400);
  } finally {
    await file.close();
  }
}

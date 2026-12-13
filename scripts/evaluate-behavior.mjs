// The explicit opt-in CLI for the behavioral evaluation lane (#90, scope 5).
//
// Without `--live` this is an offline plan: it composes the current host prompts, names the reviewed baseline and prints
// every scenario as `unmeasured`, with no provider and no network. With `--live` it still refuses unless
// `MANOLO_BEHAVIOR_EVAL=1`, so a typo, a copied command or a release script cannot spend a paid call by accident. The live
// provider is the worker's own catalog (`MANOLO_PROVIDER`/`MANOLO_MODEL`/`MANOLO_THINKING_LEVEL`), never a second client.
//
// Usage:
//   node scripts/evaluate-behavior.mjs                    # offline plan, exit 2 (unmeasured)
//   MANOLO_BEHAVIOR_EVAL=1 MANOLO_PROVIDER=... MANOLO_MODEL=... \
//     node scripts/evaluate-behavior.mjs --live           # ask each scenario once
//   ... --json
//   ... --scenarios <file> --baseline <file> --profile <name> --max-output-tokens <n>
import { BehavioralEvalError, behavioralExitCode, composeHostCompositions, loadBaseline, loadScenarios,
  planBehavioralEvaluation, renderBehavioralReport, runBehavioralEvaluation } from '../src/behavioral-eval.mjs';
import { openBlueprintSource } from '../src/blueprint-source.mjs';
import { recordBehavioralEvaluation } from '../src/eval-evidence.mjs';
import { createWorkerModels } from '../src/worker-runtime.mjs';

export const USAGE = `Usage: node scripts/evaluate-behavior.mjs [--live] [--json]
  [--scenarios <file>] [--baseline <file>] [--profile <name>] [--max-output-tokens <n>]
  [--record <file>]

Without --live this prints the offline plan and makes no provider request; every scenario reads unmeasured.
A live run additionally requires MANOLO_BEHAVIOR_EVAL=1 and the worker's MANOLO_PROVIDER/MANOLO_MODEL.`;

const VALUE_FLAGS = new Set(['--scenarios', '--baseline', '--profile', '--max-output-tokens', '--record']);

export function parseArgs(argv = []) {
  const options = { live: false, json: false, profile: undefined, maxOutputTokens: undefined,
    scenarios: undefined, baseline: undefined };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--live') { options.live = true; continue; }
    if (argument === '--json') { options.json = true; continue; }
    if (argument === '--help' || argument === '-h') { options.help = true; continue; }
    if (VALUE_FLAGS.has(argument)) {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) throw new BehavioralEvalError(`${argument} needs a value.`);
      index += 1;
      if (argument === '--scenarios') options.scenarios = value;
      if (argument === '--baseline') options.baseline = value;
      if (argument === '--profile') options.profile = value;
      if (argument === '--max-output-tokens') {
        if (!/^[1-9]\d{0,6}$/.test(value)) throw new BehavioralEvalError('--max-output-tokens needs a positive integer.');
        options.maxOutputTokens = Number(value);
      }
      if (argument === '--record') options.record = value;
      continue;
    }
    throw new BehavioralEvalError(`Unknown argument ${argument}. Try --help.`);
  }
  return options;
}

// The second key. `--live` alone is a request, not consent to spend a provider call.
export function requireLiveOptIn(env = {}) {
  if (env.MANOLO_BEHAVIOR_EVAL !== '1') {
    throw new BehavioralEvalError('Live behavioral evaluation is opt-in: set MANOLO_BEHAVIOR_EVAL=1 as well as --live.');
  }
}

// The Blueprint catalog and model profiles this worker serves, read from the same source the worker reads. Without a data
// directory there is no declared catalog, so only the reserved `default` profile can be resolved: a named profile is
// refused rather than accepted as a label. Reading the source performs no write.
export function loadDeclaredCatalog(env = {}) {
  const dataDir = env.MANOLO_DATA_DIR;
  if (typeof dataDir !== 'string' || dataDir === '') return { blueprints: new Map(), profiles: new Map() };
  const source = openBlueprintSource({
    dataDir, gitopsDir: env.MANOLO_BLUEPRINTS_DIR, legacy: env.MANOLO_WORK_BLUEPRINTS,
  });
  const { bundles } = source.effective();
  return { blueprints: bundles.blueprints, profiles: bundles.profiles };
}

export async function main(argv = process.argv.slice(2), { env = process.env } = {}) {
  const options = parseArgs(argv);
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  // Checked before anything else when live, so a refused run never composes a host or imports a provider.
  if (options.live) requireLiveOptIn(env);
  const scenarios = await loadScenarios(options.scenarios);
  const baseline = await loadBaseline(options.baseline);
  // The composition advertises the catalog this worker actually serves, and a named profile is resolved against the same
  // declarations. A reserved `default` profile needs no catalog to resolve, but the conversation still fingerprints the
  // catalog the deployment serves when one is readable.
  const catalog = loadDeclaredCatalog(env);
  const compositions = await composeHostCompositions(catalog);
  const profile = options.profile ?? baseline.profile;
  if (!options.live) {
    const report = await planBehavioralEvaluation({ scenarios, baseline, compositions,
      model: baseline.model, profile, profiles: catalog.profiles });
    if (options.record !== undefined) await recordBehavioralEvaluation({ path: options.record, report });
    process.stdout.write(options.json ? `${JSON.stringify(report, null, 2)}\n` : `${renderBehavioralReport(report)}\n`);
    return behavioralExitCode(report);
  }
  const runtime = await createWorkerModels({ mode: 'live' }, env, [...catalog.profiles.values()].map(declared => declared.model));
  const model = {
    provider: runtime.model.provider,
    modelId: runtime.model.modelId,
    ...(runtime.thinkingLevel && { thinkingLevel: runtime.thinkingLevel }),
  };
  const report = await runBehavioralEvaluation({
    scenarios, baseline, compositions, models: runtime.models, model, profile, profiles: catalog.profiles,
    ...(options.maxOutputTokens && { maxOutputTokens: options.maxOutputTokens }),
  });
  if (options.record !== undefined) await recordBehavioralEvaluation({ path: options.record, report });
  process.stdout.write(options.json ? `${JSON.stringify(report, null, 2)}\n` : `${renderBehavioralReport(report)}\n`);
  return behavioralExitCode(report);
}

if (import.meta.main) {
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

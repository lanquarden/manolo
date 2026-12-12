#!/usr/bin/env node
// The named-limit inventory: a rerunnable census of the bounds this worker's JavaScript declares, keyed by file and
// symbol, with the source expression that defines each one. It exists so a limit is a fact a reviewer can look up rather
// than a number restated in prose somewhere else.
//
// What this file is for (issue #91, "Generate an inventory keyed by file and symbol, not a fixed count"):
//
//   - `node scripts/limit-inventory.mjs` prints the inventory, the classifications and the diagnostics, and exits non-zero
//     when the inventory and its data disagree.
//   - `test/limit-inventory.test.mjs` runs the same check inside the default `node --test`, so a change that adds an
//     unclassified limit, edits a legacy initializer or leaves a stale classification behind fails the normal suite.
//
// DETECTION SCOPE, as implemented and printed by `--scope`. It is deliberately narrow and structural: the source is parsed
// with Acorn, so a name inside a comment, a string, a template or a regular expression is never mistaken for a binding, and
// a declaration inside an arrow function is found exactly like a module-level one.
//
//   files       Every `src/**/*.mjs`. Not `web/**` (TypeScript display budgets need a TS parser and are not worker caps),
//               not `test/**`, `scripts/**` or `fixtures/**` (test and tooling bounds are not runtime caps).
//   bindings    A `const` declaration with a simple identifier binding and an initializer, at module, block or function
//               scope. `let`/`var`, destructuring, a declaration without an initializer and a `for..of` head are not limits.
//   scopes      `module` is a direct statement of the module (or of a top-level export); `block` is a declaration inside a
//               block or `switch`/loop head that is not inside a function; `function` is inside a function body. A block is
//               a scope of its own: it can shadow a module name, so a bound declared there is inventoried, never exempt.
//   names       The declared name carries a magnitude word: `MAX_*`, `MIN_*`, or a `_MAX`/`_MIN`/`_LIMIT`/`_LIMITS`/
//               `_CAP`/`_CAPS`/`_BUDGET`/`_BUDGETS`/`_BOUND`/`_BOUNDS` token anywhere in the name. `MAXIMUM` is not
//               `MAX`, `NO_CAPTION` is not a cap, and a lower-case name is not a limit constant.
//   tables      A limit-named binding whose initializer is an object literal (`{ ... }` or `Object.freeze({ ... })`) is a
//               table, inventoried member by member and keyed `TABLE.member`, so a contract's own limits table cannot hide
//               a budget behind a field name. A member is keyed from its static name, including a computed literal key
//               (`{ ["bytes"]: 10 }` is `TABLE.bytes`); a key that is not a static literal is a `dynamic-table-key`
//               failure rather than a member that quietly disappears. Excluding that synthetic key is the only silent way
//               past one, and it has to be written down in the data file with a reason.
//   explicit    Two lists in the data file keep the pattern honest in both directions. `INCLUDE` names a known bound whose
//               name does not match (`WAKE_OUTCOME`, `WAKE_PROVENANCE`); `EXCLUDE` names something the pattern would catch
//               that is not a bound (a format version), with its reason. A missing include or a stale exclusion is reported.
//   aliases     A *direct* module-scope `const` whose whole initializer is another inventoried *direct* module-scope limit
//               (a local module declaration, or a named import of one from a relative module) is an alias, not a bound of
//               its own: it is not inventoried and needs no classification. The exemption stops there on purpose: a
//               declaration inside a block or a function is never an alias, because a binding of the same name declared in
//               that block, a parameter, a `let`/`var` or a destructuring pattern may be what its initializer actually
//               reads, and neither the module binding nor a shadowed one is proven statically by a name match. An
//               initializer that resolves to something that is not an inventoried module limit is not exempt either: it is
//               a new bound and must be classified. A classified key that turns into an alias is a stale classification.
//   excluded    Imports are never inventory entries: a bound is declared once and imported by its readers. Time and retry
//               policy constants without a magnitude word (`CLAIM_LEASE_MS`, `SETTLE_ATTEMPTS`, `*_TTL_MS`, `*_TIMEOUT_MS`)
//               are bounds with their own review question and are not counted here; `MAX_TTL_MS` is, because it carries a
//               `MAX`.
//
// Each entry carries the *initializer expression as written* (`2 * 60_000`, `MAX_BLUEPRINTS * MAX_BLUEPRINT_FILES`,
// `Object.freeze({ default: 20, max: 50 })`), comments stripped and whitespace collapsed. No numeric value is stored
// anywhere: the data file holds classification and legacy fingerprints, and the expression is read from the source each
// run. There is no evaluation pass, so nothing is "resolved" by guessing what an expression means.
//
// CLASSIFICATION (`scripts/limit-inventory.data.mjs`), one record per classified key, in the vocabulary #91 asks for:
//
//   class       `external-fact`     a number imposed from outside (a schema, a transport or a provider contract);
//               `consent`           a bound on what the person authorised (plan size, fan-out an owner agreed to);
//               `physical-resource` a memory, storage, transport, render or execution-capacity bound;
//               `discretionary`     a judgment call about ergonomics that could be different without breaking a promise.
//   owner       The part of the system that owns the number and must be asked before it moves.
//   rationale   Why the bound exists, what contract it holds, and what it is *not*.
//   wayOut      What a caller does instead of passing the bound, or how a maintainer raises it deliberately.
//
// Baseline. Limits that predate #91 are accepted unclassified only while their exact file+symbol key is listed in
// `LEGACY_BASELINE`, together with a fingerprint of its initializer expression. That list is explicit, not a count: adding
// a limit fails the check, so the baseline can only shrink. Editing a legacy initializer without classifying it is a
// `legacy-changed` failure, which is what stops a bound from changing quietly under an accepted legacy key. A classified
// key that disappears is `stale-classification`; a baseline key that disappears is a `stale-baseline` warning, because
// pruning it changes no behaviour.
//
// What this check does *not* claim: it does not prove that every layer of a bound agrees, or that a bound is correct for its
// readers. Those are behavioural claims, proven where the behaviour lives - the Task tools and ledger against a real pod,
// and the relay's projection against the real relay, in `test/limit-inventory.test.mjs` - not by comparing two constants
// that happen to have the same name.
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'acorn';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(SCRIPT_DIR, '..');
const SOURCE_DIR = 'src';
const DATA_FILE = join(SCRIPT_DIR, 'limit-inventory.data.mjs');

const LIMIT_NAME = /(?:^|_)(?:MAX|MIN|LIMIT|LIMITS|CAP|CAPS|BUDGET|BUDGETS|BOUND|BOUNDS)(?:_|$)/;

export const CLASSES = Object.freeze({
  EXTERNAL_FACT: 'external-fact',
  CONSENT: 'consent',
  PHYSICAL_RESOURCE: 'physical-resource',
  DISCRETIONARY: 'discretionary',
});
const CLASS_VALUES = new Set(Object.values(CLASSES));

// Printed by `--scope`, asserted by the test, and the only statement of what this census covers.
export const SCOPE = Object.freeze({
  files: ['src/**/*.mjs'],
  parser: 'acorn 8, an AST walk: comments, strings, templates and regular expressions are text, never bindings',
  binding: 'const with a simple identifier binding and an initializer, at module, block or function scope',
  scopes: 'module = a direct statement of the module or of a top-level export; block = inside a block, switch or loop head; function = inside a function body',
  names: ['MAX_*', 'MIN_*', '*_MAX', '*_MIN', '*_LIMIT(S)', '*_CAP(S)', '*_BUDGET(S)', '*_BOUND(S)'],
  tables: 'members of an object-literal initializer on a limit-named binding, keyed TABLE.member from a static name or a computed literal key; a non-literal key is reported, never skipped',
  explicit: 'INCLUDE names a known bound the pattern misses; EXCLUDE names a pattern match that is not a bound',
  aliases: 'a direct module-scope initializer that is exactly another inventoried direct module-scope limit is an alias, not a bound; a declaration inside a block or a function is never exempt',
  excludedNames: [
    'time and retry policy constants without a magnitude word (CLAIM_LEASE_MS, SETTLE_ATTEMPTS, *_TTL_MS, *_TIMEOUT_MS)',
    'let/var, lower-case names, destructuring bindings and declarations without an initializer',
    'imports and re-exports: a bound is declared once, at the file that defines it',
  ],
  excludedFiles: ['web/** (TypeScript)', 'test/**', 'scripts/**', 'fixtures/**', 'node_modules/**'],
});

const ACORN_OPTIONS = Object.freeze({ ecmaVersion: 'latest', sourceType: 'module', locations: true });

// ---------------------------------------------------------------------------------------------------------------
// Parsing. Acorn gives the declaration structure; the expression is the initializer's own source text, with comments
// blanked and whitespace collapsed, so a reformat is not a change and a comment cannot become part of a fingerprint.
// ---------------------------------------------------------------------------------------------------------------
function expressionText(source, comments, node) {
  let text = source.slice(node.start, node.end);
  for (const comment of comments) {
    if (comment.end <= node.start || comment.start >= node.end) continue;
    const from = Math.max(comment.start, node.start) - node.start;
    const to = Math.min(comment.end, node.end) - node.start;
    text = `${text.slice(0, from)}${' '.repeat(to - from)}${text.slice(to)}`;
  }
  return text.replace(/\s+/g, ' ').trim();
}

const isIdentifier = node => node?.type === 'Identifier';
const isObjectLiteral = node => node?.type === 'ObjectExpression';

// `Object.freeze({ ... })` and its bare `{ ... }` sibling: the one wrapper this codebase uses for a frozen limits table.
function tableObject(node) {
  if (isObjectLiteral(node)) return node;
  if (node?.type === 'CallExpression' && node.callee?.type === 'MemberExpression' && node.callee.object?.name === 'Object' &&
    node.callee.property?.name === 'freeze' && node.arguments.length === 1 && isObjectLiteral(node.arguments[0])) {
    return node.arguments[0];
  }
  return undefined;
}

// A member of a limits table is keyed by a static name: a plain identifier, a literal string or number, or a computed
// literal (`["bytes"]`, `[3]`, `` [`bytes`] ``). Anything else - a variable, a call, a template with a hole - has no name
// this census can key an entry by, so it is reported instead of dropped.
function staticMemberKey(property) {
  const key = property.key;
  const literal = node => node?.type === 'Literal' && (typeof node.value === 'string' || typeof node.value === 'number')
    ? String(node.value) : undefined;
  if (!property.computed) {
    if (key.type === 'Identifier') return key.name;
    return literal(key);
  }
  if (key.type === 'TemplateLiteral' && key.expressions.length === 0) return key.quasis.map(quasi => quasi.value.cooked).join('');
  return literal(key);
}

// Every child node of a parsed tree, so one walk can carry the enclosing scope down to a declaration.
function* children(node) {
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'start' || key === 'end' || key === 'range' || key === 'parent') continue;
    const value = node[key];
    if (Array.isArray(value)) {
      for (const item of value) if (item && typeof item.type === 'string') yield item;
    } else if (value && typeof value.type === 'string') yield value;
  }
}

function scanFile({ file, source }) {
  const comments = [];
  const ast = parse(source, { ...ACORN_OPTIONS, onComment: (block, text, start, end) => comments.push({ start, end }) });
  const declarations = new Map();
  const duplicates = [];
  const imports = new Map();

  const FUNCTION = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
  // "Direct module scope" is a top-level statement of the Program, or the declaration of a top-level export. Only there is
  // a bare identifier in an initializer known to name the module binding: inside a block a `let`, a `const`, a `var` or a
  // destructuring pattern of the same name can shadow it, and the module binding is not what the initializer reads. A
  // declaration in a block is therefore block scope, inventoried like any other bound and never exempt as an alias.
  // The two containers a module-scope declaration can sit in: the Program itself, or a top-level `export const`. An
  // `export default` cannot declare a `const`, so it needs no handling here.
  const DIRECT_MODULE = new Set(['Program', 'ExportNamedDeclaration']);
  const visit = (node, inFunction, directModule) => {
    if (node.type === 'ImportDeclaration') {
      for (const specifier of node.specifiers) {
        if (specifier.type !== 'ImportSpecifier') continue;
        imports.set(specifier.local.name, { specifier: node.source.value, imported: specifier.imported.name ?? specifier.imported.value });
      }
    }
    if (node.type === 'VariableDeclaration' && node.kind === 'const') {
      for (const declarator of node.declarations) {
        if (!isIdentifier(declarator.id) || declarator.init == null) continue;
        // A function is not a bound, whatever it is called; a bound declared inside it is still visited below.
        if (declarator.init.type === 'ArrowFunctionExpression' || declarator.init.type === 'FunctionExpression') continue;
        const name = declarator.id.name;
        if (declarations.has(name)) { duplicates.push(`${file}::${name}`); continue; }
        declarations.set(name, {
          file, symbol: name, scope: inFunction ? 'function' : directModule ? 'module' : 'block', line: declarator.loc.start.line, init: declarator.init,
          expression: expressionText(source, comments, declarator.init),
        });
      }
    }
    const inner = inFunction || FUNCTION.has(node.type);
    const childDirectModule = directModule && DIRECT_MODULE.has(node.type);
    for (const child of children(node)) visit(child, inner, childDirectModule);
  };
  visit(ast, false, true);
  return { file, declarations, duplicates, imports, source, comments };
}

const listSourceFiles = root => {
  const found = [];
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) { walk(path); continue; }
      if (entry.name.endsWith('.mjs')) found.push(relative(root, path).split('\\').join('/'));
    }
  };
  walk(join(root, SOURCE_DIR));
  return found.sort();
};

export function loadLimitInventoryData() {
  return import(DATA_FILE);
}

// ---------------------------------------------------------------------------------------------------------------
// The inventory: declarations, table members, explicit includes, aliases and exclusions.
// ---------------------------------------------------------------------------------------------------------------
export async function buildLimitInventory({ root = REPO_ROOT, data } = {}) {
  const inventoryData = data ?? await loadLimitInventoryData();
  const files = listSourceFiles(root);
  const scanned = new Map();
  for (const file of files) scanned.set(file, scanFile({ file, source: readFileSync(join(root, file), 'utf8') }));

  const keyOf = (file, symbol) => `${file}::${symbol}`;
  const includes = new Map((inventoryData.INCLUDE ?? []).map(record => [record.key, record]));
  const excludes = new Map(Object.entries(inventoryData.EXCLUDE ?? {}));
  const classified = inventoryData.CLASSIFIED ?? {};
  const failures = [];
  const warnings = [];

  // A name is a limit if it carries a magnitude word, or if the data file names it explicitly; an explicit exclusion wins.
  const limitNamed = (file, symbol) => includes.has(keyOf(file, symbol)) ||
    (LIMIT_NAME.test(symbol) && !excludes.has(keyOf(file, symbol)));

  // The final inventoried declaration an initializer identifier resolves to, following local declarations and named imports
  // of relative modules. Only a direct module-scope declaration answers: a block or function declaration of the same name
  // is a different binding, and treating it as the module one is how a shadowed name would silently exempt a real bound. An
  // undefined answer means "not a statically known module limit", which keeps a bound that merely reads a variable
  // classified like any other.
  const inventoriedKey = (file, name, seen = new Set()) => {
    const scan = scanned.get(file);
    if (!scan) return undefined;
    const token = keyOf(file, name);
    if (seen.has(token)) return undefined;
    seen.add(token);
    const local = scan.declarations.get(name);
    if (local) {
      if (local.scope !== 'module') return undefined;
      if (!limitNamed(file, name)) return undefined;
      return isIdentifier(local.init) ? inventoriedKey(file, local.init.name, seen) ?? token : token;
    }
    const imported = scan.imports.get(name);
    if (!imported || !imported.specifier.startsWith('.')) return undefined;
    const targetFile = relative(root, resolve(root, dirname(file), imported.specifier)).split('\\').join('/');
    return inventoriedKey(targetFile, imported.imported, seen);
  };

  const entries = [];
  const aliases = [];
  const excludedSeen = new Set();
  for (const scan of scanned.values()) {
    for (const declaration of scan.declarations.values()) {
      const declarationKey = keyOf(declaration.file, declaration.symbol);
      const named = LIMIT_NAME.test(declaration.symbol) || includes.has(declarationKey);
      if (!named) continue;
      if (excludes.has(declarationKey)) { excludedSeen.add(declarationKey); continue; }
      if (isIdentifier(declaration.init) && declaration.scope === 'module') {
        const target = inventoriedKey(declaration.file, declaration.init.name);
        if (target !== undefined && target !== declarationKey) {
          aliases.push({ key: declarationKey, file: declaration.file, symbol: declaration.symbol, line: declaration.line, aliasOf: target });
          continue;
        }
      }
      const table = tableObject(declaration.init);
      // An object literal bound to a limit-named binding is a table: each member is a bound, the binding itself is the
      // document that declares them.
      if (table === undefined) {
        entries.push({
          key: declarationKey, file: declaration.file, symbol: declaration.symbol, kind: 'declaration',
          scope: declaration.scope, line: declaration.line, expression: declaration.expression,
          ...(includes.has(declarationKey) && { explicit: true }),
        });
        continue;
      }
      for (const property of table.properties) {
        // A spread copies members whose keys are elsewhere; it cannot be keyed here, and it is not silently dropped either.
        const name = property.type === 'Property' ? staticMemberKey(property) : undefined;
        if (name === undefined) {
          const written = property.type === 'Property'
            ? expressionText(scan.source, scan.comments, property.key)
            : expressionText(scan.source, scan.comments, property);
          const memberKey = keyOf(declaration.file, `${declaration.symbol}[${written}]`);
          if (excludes.has(memberKey)) { excludedSeen.add(memberKey); continue; }
          failures.push({
            code: 'dynamic-table-key', key: memberKey,
            message: `${memberKey} is a member of the ${declaration.symbol} limit table whose key is not a static literal (\`${written}\`); give the member a static name, or add this key to EXCLUDE with the reason it is not a bound.`,
          });
          continue;
        }
        const memberKey = keyOf(declaration.file, `${declaration.symbol}.${name}`);
        if (excludes.has(memberKey)) { excludedSeen.add(memberKey); continue; }
        entries.push({
          key: memberKey, file: declaration.file, symbol: `${declaration.symbol}.${name}`, kind: 'member',
          scope: declaration.scope, line: property.loc.start.line,
          expression: expressionText(scan.source, scan.comments, property.value),
        });
      }
    }
  }

  // The two explicit lists are promises about the tree: a missing include and a stale exclusion are both reported.
  for (const [key, record] of includes) {
    if (!entries.some(entry => entry.key === key) && !aliases.some(alias => alias.key === key)) {
      failures.push({ code: 'missing-include', key, message: `${key} is in INCLUDE (${record.reason}) but no such declaration exists.` });
    }
  }
  for (const [key, reason] of excludes) {
    if (!excludedSeen.has(key)) warnings.push({ code: 'stale-exclusion', key, message: `${key} is excluded (${reason}) but nothing matches it any more; prune the exclusion.` });
    if (classified[key]) failures.push({ code: 'excluded-and-classified', key, message: `${key} is both EXCLUDE and CLASSIFIED; one of the two is wrong.` });
  }

  const index = new Map();
  const ambiguous = new Set();
  for (const entry of entries) {
    if (index.has(entry.key)) { ambiguous.add(entry.key); continue; }
    index.set(entry.key, entry);
  }
  for (const scan of scanned.values()) {
    for (const key of scan.duplicates) if (entries.some(entry => entry.key === key)) ambiguous.add(key);
  }
  for (const key of ambiguous) failures.push({ code: 'ambiguous-key', key, message: `${key} is declared more than once in one file; give each bound a distinct name so the inventory stays keyed by file+symbol.` });

  // Baseline fingerprints: an accepted legacy key records the initializer it was accepted at. Editing that initializer is a
  // change to a live bound, so the key stops being untouched legacy and must be classified or re-baselined on purpose.
  const baseline = new Map();
  for (const [file, symbols] of Object.entries(inventoryData.LEGACY_BASELINE ?? {})) {
    for (const [symbol, fingerprint] of Object.entries(symbols ?? {})) baseline.set(keyOf(file, symbol), fingerprint);
  }
  for (const [key, fingerprint] of baseline) {
    const entry = index.get(key);
    if (!entry) { warnings.push({ code: 'stale-baseline', key, message: `${key} is in LEGACY_BASELINE but no longer exists; prune it.` }); continue; }
    if (classified[key]) { failures.push({ code: 'duplicate-baseline', key, message: `${key} is both classified and in LEGACY_BASELINE; remove the baseline entry.` }); continue; }
    if (entry.expression !== fingerprint) {
      failures.push({
        code: 'legacy-changed', key,
        message: `${key} was accepted as legacy with initializer \`${fingerprint}\` but now reads \`${entry.expression}\`; classify it or update the baseline deliberately.`,
      });
    }
  }

  for (const [key, entry] of index) {
    entry.baseline = baseline.has(key);
    const record = classified[key];
    if (record) {
      entry.status = 'classified';
      entry.classification = record;
      if (!CLASS_VALUES.has(record.class)) failures.push({ code: 'invalid-classification', key, message: `${key} has class ${JSON.stringify(record.class)}; use one of ${[...CLASS_VALUES].join(', ')}.` });
      for (const field of ['owner', 'rationale', 'wayOut']) {
        if (typeof record[field] !== 'string' || record[field].trim() === '') failures.push({ code: 'invalid-classification', key, message: `${key} is missing ${field}.` });
      }
      continue;
    }
    if (entry.baseline) { entry.status = 'legacy'; continue; }
    entry.status = 'unclassified';
    failures.push({ code: 'unclassified', key, message: `${key} (\`${entry.expression}\`) is a named limit with no classification; add it to scripts/limit-inventory.data.mjs.` });
  }

  // A classified key that is no longer a declaration - including one that became an alias or was deleted - is stale.
  for (const key of Object.keys(classified)) {
    if (!index.has(key)) failures.push({ code: 'stale-classification', key, message: `${key} is classified but is no longer a declared bound; remove the record or restore the limit.` });
  }

  const limits = [...index.values()].sort((left, right) => left.file.localeCompare(right.file) || left.symbol.localeCompare(right.symbol));
  const summary = {
    files: files.length,
    total: limits.length,
    declarations: limits.filter(entry => entry.kind === 'declaration').length,
    members: limits.filter(entry => entry.kind === 'member').length,
    explicit: limits.filter(entry => entry.explicit).length,
    aliases: aliases.length,
    classified: limits.filter(entry => entry.status === 'classified').length,
    legacy: limits.filter(entry => entry.status === 'legacy').length,
    unclassified: limits.filter(entry => entry.status === 'unclassified').length,
  };

  return {
    scope: SCOPE, root, summary, limits, aliases,
    investigations: inventoryData.INVESTIGATIONS ?? [],
    failures, warnings, ok: failures.length === 0,
  };
}

export function renderReport(report) {
  const lines = [];
  lines.push(`Named limit inventory — ${report.summary.files} files under ${SCOPE.files.join(', ')}, parsed with Acorn`);
  lines.push(`Detection scope: ${SCOPE.binding}; names ${SCOPE.names.join(', ')}; ${SCOPE.tables}; ${SCOPE.aliases}.`);
  lines.push(`Explicit: ${SCOPE.explicit}. Excluded: ${SCOPE.excludedNames.join('; ')}. Files: ${SCOPE.excludedFiles.join(', ')}.`);
  lines.push('');
  lines.push(`${report.summary.total} named limits: ${report.summary.declarations} declarations, ${report.summary.members} table members, ${report.summary.explicit} explicit includes; ${report.summary.classified} classified, ${report.summary.legacy} legacy baseline, ${report.summary.unclassified} unclassified; ${report.summary.aliases} aliases not counted.`);
  lines.push('');
  let file = '';
  for (const entry of report.limits) {
    if (entry.file !== file) { file = entry.file; lines.push(file); }
    const status = entry.status === 'classified' ? entry.classification.class : entry.status;
    const scope = entry.scope === 'module' ? '' : entry.scope === 'function' ? ' [function]' : ' [block]';
    lines.push(`  ${entry.symbol.padEnd(34)} ${entry.expression}  (${status})${scope}${entry.explicit ? ' [explicit]' : ''}`);
  }
  lines.push('');
  for (const [number, investigation] of report.investigations.entries()) {
    lines.push(`Investigation ${number + 1}: ${investigation.title}`);
    for (const line of investigation.finding) lines.push(`  ${line}`);
    lines.push(`  Behavioural gates: ${investigation.gates.join(' ')}`);
    lines.push('');
  }
  if (report.failures.length > 0) {
    lines.push(`FAIL (${report.failures.length})`);
    for (const failure of report.failures) lines.push(`  [${failure.code}] ${failure.message}`);
  } else {
    lines.push('OK: every named limit is classified or an explicit legacy fingerprint, every classification exists, and both explicit lists hold.');
  }
  if (report.warnings.length > 0) {
    lines.push(`Warnings (${report.warnings.length})`);
    for (const warning of report.warnings) lines.push(`  [${warning.code}] ${warning.message}`);
  }
  return lines.join('\n');
}

// The unclassified keys with their current expressions, shaped like `LEGACY_BASELINE`, for a limit that is genuinely being
// accepted as legacy so the rest of the tree is not blocked on it. It never writes the data file: accepting a new limit
// stays a deliberate edit, which is the only thing that keeps the baseline shrinking instead of silently absorbing the tree.
export function emitBaseline(report) {
  const grouped = {};
  for (const entry of report.limits.filter(candidate => candidate.status === 'unclassified')) {
    (grouped[entry.file] ??= {})[entry.symbol] = entry.expression;
  }
  const ordered = {};
  for (const file of Object.keys(grouped).sort()) {
    ordered[file] = {};
    for (const symbol of Object.keys(grouped[file]).sort()) ordered[file][symbol] = grouped[file][symbol];
  }
  return JSON.stringify(ordered, null, 2);
}

export async function main(argv = process.argv.slice(2)) {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write([
      'Usage: node scripts/limit-inventory.mjs [--json|--scope|--emit-baseline]',
      '  --json           machine-readable inventory, classifications, diagnostics and aliases',
      '  --scope          print the documented detection scope and exit',
      '  --emit-baseline  print the unclassified keys with their current expressions, per file (never writes the data file)',
      'Exit code is 1 when a limit is unclassified, a legacy initializer changed, a classification is stale or invalid, or an explicit list does not hold.',
      '',
    ].join('\n'));
    return 0;
  }
  if (argv.includes('--scope')) { process.stdout.write(`${JSON.stringify(SCOPE, null, 2)}\n`); return 0; }
  const report = await buildLimitInventory();
  if (argv.includes('--json')) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else if (argv.includes('--emit-baseline')) process.stdout.write(`${emitBaseline(report)}\n`);
  else process.stdout.write(`${renderReport(report)}\n`);
  return report.ok ? 0 : 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}

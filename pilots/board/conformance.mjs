// Runs the pinned upstream conformance kit against an isolated temporary Board, twice:
//
//   1. in process, with the kit's default options (the baseline: 99 passed, 33 skipped on 0.75.0);
//   2. over real HTTP through the package's own `vb conformance --url`, which passes `withHeaders`
//      and therefore also runs the x-board-profile and x-board-can checks.
//
// It prints a group summary with each skip and failure, writes both reports, and exits non-zero on
// a failed check or on a mismatch in what the run could exercise. No network, no production Board.
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { board } from '@vercel/board'
import { local } from '@vercel/board/backend-local'
import { conformance } from '@vercel/board/conformance'
import { newTokens, startBoard } from './server.mjs'

const PINNED = '0.75.0'
const require = createRequire(import.meta.url)
const entry = require.resolve('@vercel/board')
const cli = join(dirname(entry), 'cli.mjs')

function argument(name, fallback = null) {
  const at = process.argv.indexOf(name)
  if (at === -1) return fallback
  const value = process.argv[at + 1]
  if (value === undefined || value.startsWith('--')) throw new Error(`${name} needs a value`)
  return value
}

/** Every check grouped, in the report's order, with its passes, failures and skips. */
function summarize(report) {
  const groups = new Map()
  for (const check of report.checks) {
    const counts = groups.get(check.group) ?? { passed: 0, failed: 0, skipped: 0 }
    counts[check.status] += 1
    groups.set(check.group, counts)
  }
  return {
    total: report.checks.length,
    passed: report.checks.filter((check) => check.status === 'passed').length,
    failed: report.checks.filter((check) => check.status === 'failed'),
    skipped: report.checks.filter((check) => check.status === 'skipped'),
    groups: [...groups].map(([group, counts]) => ({ group, ...counts })),
    ok: report.ok,
  }
}

function describe(summary, label) {
  console.log(`${label}: ${summary.total} checks, ${summary.passed} passed, ${summary.failed.length} failed, ${summary.skipped.length} skipped`)
  console.log(`  ${summary.groups.map((group) => `${group.group} ${group.passed}/${group.failed}/${group.skipped}`).join('  ')}`)
  for (const check of summary.skipped) console.log(`  skipped  ${check.group}: ${check.name}\n           ${check.detail ?? 'no detail'}`)
  for (const check of summary.failed) console.log(`  FAILED   ${check.group}: ${check.name}\n           ${check.detail ?? 'no detail'}`)
}

/** One `vb conformance` run over HTTP, as a script would use the board. The token never prints. */
async function overHttp(url, token) {
  const env = { ...process.env, BOARD_TOKEN: token, NO_COLOR: '1' }
  delete env.BOARD_URL
  delete env.BOARD_PROFILE
  delete env.BOARD_AVATAR
  const child = spawn(process.execPath, [cli, 'conformance', '--url', url, '--json'], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => (stdout += chunk))
  child.stderr.on('data', (chunk) => (stderr += chunk))
  const timer = setTimeout(() => child.kill('SIGKILL'), 180_000)
  const code = await new Promise((resolve) => child.on('close', resolve))
  clearTimeout(timer)
  if (code !== 0 && code !== 1) throw new Error(`vb conformance exited ${code}: ${stderr.trim().slice(0, 2000)}`)
  try {
    return JSON.parse(stdout)
  } catch {
    throw new Error(`vb conformance printed no JSON report (exit ${code}): ${stderr.trim().slice(0, 2000)} ${stdout.trim().slice(0, 2000)}`)
  }
}

const scratch = await mkdtemp(join(tmpdir(), 'manolo-board-conformance-'))
const tokens = newTokens(['owner'])
try {
  const pinned = JSON.parse(await readFile(join(dirname(entry), '..', 'package.json'), 'utf8')).version
  if (pinned !== PINNED) throw new Error(`expected @vercel/board ${PINNED}, resolved ${pinned}`)

  // A disk-local board's long-poll timers are unref'd, so the kit's `wait` checks would let the
  // event loop drain mid-run. One ref'd interval holds the process open for the duration.
  const keepAlive = setInterval(() => {}, 1000)
  let inProcessReport
  try {
    inProcessReport = await conformance(board({ backend: local({ dir: join(scratch, 'local') }) }))
  } finally {
    clearInterval(keepAlive)
  }
  const inProcess = summarize(inProcessReport)
  const running = await startBoard({ dir: join(scratch, 'http'), tokens })
  let httpReport
  try {
    httpReport = await overHttp(running.url, tokens.owner)
  } finally {
    await running.close()
  }
  const http = summarize(httpReport)

  console.log(`@vercel/board ${pinned}, test Board on this machine`)
  describe(inProcess, 'in process, default kit options')
  console.log('')
  describe(http, 'over HTTP via vb conformance --url (with request headers)')

  // Skips must be kit options (`withCan`/`withHeaders` not passed, a board with no team), never a
  // capability the board answered 501 to. That distinction is what the issue asks to prove.
  const notKept = [...inProcessReport.checks, ...httpReport.checks].filter((check) => check.status === 'skipped' && /^not kept here/.test(check.detail ?? ''))
  const statusOf = (report, name) => report.checks.find((check) => check.name === name)?.status ?? 'missing'
  const headerCheck = 'takes a profile and its avatar as one x-board-profile header, and shows both on what it writes'
  const canCheck = 'narrows a caller to what its x-board-can says'
  const narrowed = http.failed.length === 0 && http.passed > inProcess.passed

  const reportDir = argument('--report-dir')
  const written = []
  if (reportDir) {
    await mkdir(reportDir, { recursive: true })
    await writeFile(join(reportDir, 'in-process.json'), `${JSON.stringify({ pinned, summary: inProcess }, null, 2)}\n`)
    await writeFile(join(reportDir, 'http.json'), `${JSON.stringify({ pinned, summary: http }, null, 2)}\n`)
    written.push(join(reportDir, 'in-process.json'), join(reportDir, 'http.json'))
    console.log(`\nreports: ${written.join(', ')}`)
  }

  const failures = []
  if (!inProcess.ok) failures.push('in-process kit reported a failure')
  if (!http.ok) failures.push('HTTP kit reported a failure')
  if (notKept.length > 0) failures.push(`${notKept.length} check(s) skipped as 'not kept here' (a 501), not a kit option`)
  if (!narrowed) failures.push('the HTTP run did not exercise more checks than the in-process baseline')
  if (statusOf(httpReport, headerCheck) !== 'passed') failures.push('the x-board-profile header check did not run and pass over HTTP')
  if (statusOf(httpReport, canCheck) !== 'passed') failures.push('the x-board-can narrowing check did not run and pass over HTTP')
  if (failures.length > 0) {
    console.error(`\nCONFORMANCE FAILED: ${failures.join('; ')}`)
    process.exitCode = 1
  } else {
    console.log(`\nCONFORMANCE PASSED: ${http.passed}/${http.total} over HTTP, ${inProcess.passed}/${inProcess.total} in process; header and narrowing checks ran.`)
  }
} finally {
  await rm(scratch, { recursive: true, force: true })
}

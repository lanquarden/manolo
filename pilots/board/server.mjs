// A loopback-only host for the pinned upstream Board. It is a pilot: one process, one SQLite file,
// real Board HTTP routes, and a host verifier that maps a bearer token to a personal principal.
// `authenticate` is an upstream option (docs/01-board/01-mounting.md#callers-of-your-own), not a
// custom backend or protocol: routing, access, tasks and claims all stay `board()`'s.
//
// Tokens are generated per run, never persisted and never printed. They are not credentials for
// any real board, and this process binds 127.0.0.1 only.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { Readable } from 'node:stream'
import { board } from '@vercel/board'
import { local } from '@vercel/board/backend-local'

/** Where the board is mounted, so discovery names the same URL clients call. */
export const BASE_PATH = '/api/board'
/** The pilot's personal principals. `mallory` is the non-member used to prove denial. */
export const PRINCIPALS = ['ada', 'grace', 'mallory']
/** A request body larger than this is refused; the pilot posts JSON only. */
const BODY_MAX = 1024 * 1024

/** A principal in the board's own ID scheme: `pilot:user:ada`, a person, handle `ada`. */
export function principalOf(name) {
  return { id: `pilot:user:${name}`, kind: 'person', handle: name }
}

/** One random token per named principal, for this run only. */
export function newTokens(names = PRINCIPALS) {
  return Object.fromEntries(names.map((name) => [name, randomBytes(32).toString('base64url')]))
}

/** An ephemeral loopback port, so discovery can name the exact URL before the listener starts. */
export async function reservePort() {
  const probe = createServer()
  await new Promise((resolve, reject) => {
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', resolve)
  })
  const { port } = probe.address()
  await new Promise((resolve) => probe.close(resolve))
  return port
}

const digest = (token) => createHash('sha256').update(token, 'utf8').digest()

/**
 * The host verifier: a bearer token it knows is one of the pilot's people, and anything else is
 * either no credential (null, which the board answers 401) or a credential that fails (401).
 * Comparison is whole-length and constant-time over the stored digests.
 */
function verifier(tokens) {
  const known = Object.entries(tokens).map(([name, token]) => [digest(token), principalOf(name)])
  return async (request) => {
    const match = /^Bearer (.+)$/.exec(request.headers.get('authorization') ?? '')
    if (!match) return null
    const given = digest(match[1])
    let found = null
    for (const [stored, principal] of known) {
      if (stored.length === given.length && timingSafeEqual(stored, given)) found = principal
    }
    if (found !== null) return found
    return Response.json({ error: { code: 'unauthorized' } }, { status: 401 })
  }
}

/** The pilot board's request handler, with a body cap and the board's own `fetch`. */
function handler({ fetch, port }) {
  return async (request, response) => {
    try {
      const chunks = []
      let size = 0
      for await (const chunk of request) {
        size += chunk.length
        if (size > BODY_MAX) {
          response.writeHead(413, { 'content-type': 'application/json' })
          return response.end(JSON.stringify({ error: { code: 'too_large' } }))
        }
        chunks.push(chunk)
      }
      const body = chunks.length === 0 ? undefined : Buffer.concat(chunks)
      const headers = new Headers()
      for (const [name, value] of Object.entries(request.headers)) {
        if (value === undefined) continue
        for (const one of Array.isArray(value) ? value : [value]) headers.append(name, one)
      }
      const answer = await fetch(new Request(`http://127.0.0.1:${port}${request.url}`, { method: request.method, headers, ...(body === undefined ? {} : { body }) }))
      const sent = {}
      for (const [name, value] of answer.headers) sent[name] = value
      response.writeHead(answer.status, sent)
      if (!answer.body) return response.end()
      Readable.fromWeb(answer.body).pipe(response)
    } catch (error) {
      if (!response.headersSent) {
        response.writeHead(500, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: { code: 'pilot_host_error' } }))
      } else response.destroy()
      // A broken request must not take the pilot down; names only, no request content.
      console.error(`pilot host: request failed (${error?.name ?? 'Error'}: ${error?.code ?? 'unknown'})`)
    }
  }
}

/**
 * Starts the pilot board on an ephemeral loopback port over `dir`, which must be an isolated
 * temporary directory: `local()` keeps one SQLite file (`local.db`) and its attachments there.
 */
export async function startBoard({ dir, tokens, wrapFetch = fetch => fetch }) {
  if (!dir) throw new Error('startBoard needs an isolated temporary directory')
  if (!tokens || Object.keys(tokens).length === 0) throw new Error('startBoard needs at least one principal token')
  const port = await reservePort()
  const url = `http://127.0.0.1:${port}${BASE_PATH}`
  const backend = local({ dir })
  const team = board({ backend, url, basePath: BASE_PATH, authenticate: verifier(tokens) })
  const server = createServer(handler({ fetch: wrapFetch(team.fetch), port }))
  let closed = false
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', resolve)
  })
  return {
    url,
    dir,
    tokens,
    team,
    backend,
    /** The listener's own state, so a pilot can prove a failed scenario really closed it. */
    get listening() {
      return server.listening
    },
    get closed() {
      return closed
    },
    async close() {
      if (closed) return
      closed = true
      server.closeAllConnections?.()
      await new Promise((resolve) => server.close(resolve))
      await backend.close()
    },
  }
}

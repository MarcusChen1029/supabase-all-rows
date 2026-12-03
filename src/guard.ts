import { AllRowsError } from './errors'

/** What the guard saw when a read came back cut off. It never holds row data, filters or keys. */
export interface CutOffReport {
  /** URL path of the table, view or function. No query string. */
  path: string
  kind: 'table' | 'rpc'
  /** Rows in the response. */
  received: number
  /**
   * The server's count, when it sent one larger than `received`, else null.
   * Above the row limit it is an estimate, so read it as "more than you got".
   */
  total: number | null
  /** False when the guard is inferring from a row count or an estimate, and could be wrong. */
  certain: boolean
}

export type OnCutOff = 'warn' | 'throw' | ((report: CutOffReport) => void)

export type GuardOptions =
  | { check?: 'exact'; onCutOff?: OnCutOff; restPath?: string; fetch?: typeof fetch }
  | { check: 'fast'; limit: number; onCutOff?: OnCutOff; restPath?: string; fetch?: typeof fetch }

const DEFAULT_REST_PATH = '/rest/v1/'
const COUNT_PREFERENCE = /count=(exact|planned|estimated)/
const CONTENT_RANGE = /^\s*(?:(\d+)-(\d+)|\*)\/(\d+|\*)\s*$/

interface WatchedRead {
  path: string
  kind: 'table' | 'rpc'
  headers: Headers
}

/** Returns what the guard needs to know about a request, or null when the request is not one it watches. */
function watchedRead(input: RequestInfo | URL, init: RequestInit | undefined, restPath: string): WatchedRead | null {
  const request = typeof input === 'object' && 'url' in input ? input : null
  let url: URL
  let headers: Headers
  try {
    const raw = typeof input === 'string' ? input : request ? request.url : String(input)
    url = new URL(raw, (globalThis as { location?: { href?: string } }).location?.href)
    headers = new Headers(init?.headers ?? request?.headers)
  } catch {
    return null
  }

  const at = url.pathname.indexOf(restPath)
  if (at === -1) return null
  const resource = url.pathname.slice(at + restPath.length)
  if (resource === '') return null
  const kind = resource.startsWith('rpc/') ? 'rpc' : 'table'

  const method = (init?.method ?? request?.method ?? 'GET').toUpperCase()
  if (method !== 'GET' && !(method === 'POST' && kind === 'rpc')) return null

  // Reads the caller bounded on purpose, and single-row reads, are not cut-offs.
  if (url.searchParams.has('limit') || url.searchParams.has('offset')) return null
  if (headers.has('range')) return null
  if (headers.get('accept')?.includes('application/vnd.pgrst.object')) return null

  return { path: url.pathname, kind, headers }
}

function describe(report: CutOffReport): string {
  const { path, received, total, certain } = report
  const advice = ' Use fetchAll() to read every row, or add .range() or .limit() if a part is what you want.'
  if (!certain) {
    const why = total === null ? 'exactly the limit this guard was given' : `the server estimates ${total}`
    return `[supabase-all-rows] ${path} may have been cut off at the server's row limit: received ${received} rows, ${why}.${advice}`
  }
  const count = total === null ? 'the server reports more' : `the server reports ${total}`
  return `[supabase-all-rows] ${path} was cut off at the server's row limit: received ${received} rows, ${count}.${advice}`
}

/** The response a query gets under `onCutOff: 'throw'`: an error in PostgREST's own error shape. */
function failure(report: CutOffReport): Response {
  const body = {
    code: 'CUT_OFF',
    message: describe(report),
    details: null,
    hint: null,
  }
  return new Response(JSON.stringify(body), {
    status: 400,
    statusText: 'Bad Request',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  })
}

/** Undoes what the count the guard added did to a response: status 206 and a total in Content-Range. */
function withoutCount(response: Response, contentRange: string): Response {
  const headers = new Headers(response.headers)
  headers.set('Content-Range', contentRange.replace(/\/\s*\d+\s*$/, '/*'))
  const partial = response.status === 206
  return new Response(response.body, {
    status: partial ? 200 : response.status,
    statusText: partial ? 'OK' : response.statusText,
    headers,
  })
}

function badOption(message: string): AllRowsError {
  return new AllRowsError('BAD_OPTION', message)
}

/**
 * Wraps `fetch` so that reads the server cut off at its row limit are reported.
 * Pass the result to `createClient(url, key, { global: { fetch: guardFetch() } })`.
 *
 * The guard reads only the request URL, method and headers, and the response
 * status and `Content-Range`. It never reads a response body.
 */
export function guardFetch(options: GuardOptions = {}): typeof fetch {
  const check = options.check ?? 'exact'
  if (check !== 'exact' && check !== 'fast') {
    throw badOption(`check must be 'exact' or 'fast', got ${String(check)}.`)
  }
  const limit = (options as { limit?: unknown }).limit
  if (check === 'fast' && !(typeof limit === 'number' && Number.isInteger(limit) && limit > 0)) {
    throw badOption(
      "check: 'fast' needs limit: the max rows setting of your project, as a positive whole number. " +
        'There is no default, because a wrong guess would miss cut-offs silently.',
    )
  }
  const onCutOff = options.onCutOff ?? 'warn'
  if (onCutOff !== 'warn' && onCutOff !== 'throw' && typeof onCutOff !== 'function') {
    throw badOption(`onCutOff must be 'warn', 'throw' or a function, got ${String(onCutOff)}.`)
  }
  if (check === 'fast' && onCutOff === 'throw') {
    throw badOption(
      "onCutOff: 'throw' needs check: 'exact'. Fast mode only guesses, so it would fail queries that were complete. " +
        "Use 'warn' or a function with check: 'fast'.",
    )
  }
  let restPath = options.restPath ?? DEFAULT_REST_PATH
  if (typeof restPath !== 'string' || restPath === '') {
    throw badOption('restPath must be a non-empty string such as "/rest/v1/".')
  }
  if (!restPath.endsWith('/')) restPath += '/'
  const inner: typeof fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init))

  return async (input, init) => {
    const read = watchedRead(input, init, restPath)
    if (!read) return inner(input, init)

    const prefer = read.headers.get('prefer')
    const callerCount = prefer?.match(COUNT_PREFERENCE)?.[1]
    const addCount = check === 'exact' && callerCount === undefined

    let response: Response
    if (addCount) {
      read.headers.set('prefer', prefer ? `${prefer},count=estimated` : 'count=estimated')
      // A plain object, not a Headers instance: some fetch implementations drop the latter.
      response = await inner(input, { ...init, headers: Object.fromEntries(read.headers) })
    } else {
      response = await inner(input, init)
    }

    if (!response.ok) return response
    const contentRange = response.headers.get('content-range')
    const parsed = contentRange === null ? null : CONTENT_RANGE.exec(contentRange)
    if (contentRange === null || !parsed) return response
    const received = parsed[1] === undefined ? 0 : Number(parsed[2]) - Number(parsed[1]) + 1
    const total = parsed[3] === '*' ? null : Number(parsed[3])
    if (received < 0) return response

    let cutOff = false
    let certain = false
    if (total !== null) {
      // A complete result always has a total equal to its rows.
      cutOff = total !== received
      // A planned count is the planner's guess at every size, so it can differ for a complete result too.
      certain = callerCount !== 'planned'
    } else if (check === 'fast') {
      cutOff = received === limit
    }

    if (cutOff) {
      const report: CutOffReport = {
        path: read.path,
        kind: read.kind,
        received,
        total: total !== null && total > received ? total : null,
        certain,
      }
      if (typeof onCutOff === 'function') {
        onCutOff(report)
      } else if (onCutOff === 'throw' && certain) {
        // Returned as an error response rather than a rejection: supabase-js
        // retries a GET whose fetch rejects, which would re-run the query.
        void response.body?.cancel().catch(() => {})
        return failure(report)
      } else {
        // 'warn', and 'throw' when the guard is only guessing: a guess must not fail a query.
        console.warn(describe(report))
      }
    }

    return addCount && total !== null ? withoutCount(response, contentRange) : response
  }
}

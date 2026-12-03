/**
 * A fake PostgREST `fetch` for unit tests.
 *
 * It answers any path as a table of rows `{ id: 1..rows }`. Statuses and
 * `Content-Range` values follow docs/postgrest-behaviour.md, which was measured
 * against a real server. The integration tests check the same behaviour for real.
 */

export interface FakeOptions {
  /** Rows in the table. */
  rows: number
  /** The server's row cap (`db-max-rows`). */
  maxRows: number
  /** What the query planner thinks the row count is. Defaults to the truth. */
  estimate?: number
}

export interface Fake {
  fetch: typeof fetch
  calls: Array<{ url: URL; method: string; prefer: string | null }>
  setRows(n: number): void
  /** The next request gets this error response instead of data. */
  failNext(status: number, body: object): void
  /** When true, responses carry no `Content-Range` (as if a proxy removed it). */
  dropContentRange: boolean
}

const JSON_TYPE = 'application/json; charset=utf-8'

export function fakePostgrest(options: FakeOptions): Fake {
  let rows = options.rows
  let pendingFailure: { status: number; body: object } | null = null

  const fake: Fake = {
    calls: [],
    dropContentRange: false,
    setRows(n) {
      rows = n
    },
    failNext(status, body) {
      pendingFailure = { status, body }
    },
    fetch: async (input, init) => {
      const request = new Request(input, init)
      const url = new URL(request.url)
      const method = request.method
      const prefer = request.headers.get('prefer')
      fake.calls.push({ url, method, prefer })

      if (pendingFailure) {
        const { status, body } = pendingFailure
        pendingFailure = null
        return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': JSON_TYPE } })
      }

      const isRpc = url.pathname.includes('/rpc/')
      const isRead = method === 'GET' || method === 'HEAD' || (method === 'POST' && isRpc)
      if (!isRead) return new Response(null, { status: 201 })

      // The rows the query matches, before any limit.
      let ids = Array.from({ length: rows }, (_, i) => i + 1)
      const idFilter = url.searchParams.get('id')?.match(/^eq\.(\d+)$/)
      if (idFilter) ids = ids.filter((id) => id === Number(idFilter[1]))
      if ((url.searchParams.get('order') ?? '').split(',').includes('id.desc')) ids.reverse()
      const matched = ids.length

      // The window asked for, then the server cap on top of it.
      const rangeHeader = request.headers.get('range')?.match(/^(\d+)-(\d*)$/)
      let offset = 0
      let limit = Infinity
      if (rangeHeader) {
        offset = Number(rangeHeader[1])
        if (rangeHeader[2] !== '') limit = Number(rangeHeader[2]) - offset + 1
      }
      if (url.searchParams.has('offset')) offset = Number(url.searchParams.get('offset'))
      if (url.searchParams.has('limit')) limit = Number(url.searchParams.get('limit'))
      const page = ids.slice(offset, offset + Math.min(limit, options.maxRows))

      // The total, when a count was asked for.
      const countKind = prefer?.match(/count=(exact|planned|estimated)/)?.[1]
      const estimate = options.estimate ?? matched
      let total: number | null = null
      if (countKind === 'exact') total = matched
      if (countKind === 'planned') total = estimate
      if (countKind === 'estimated') {
        total = matched <= options.maxRows ? matched : Math.max(estimate, options.maxRows + 1)
      }

      const headers = new Headers({ 'Content-Type': JSON_TYPE })
      const totalText = total === null ? '*' : String(total)

      const range = page.length === 0 ? '*' : `${offset}-${offset + page.length - 1}`

      if (total !== null && offset > total) {
        // The real server names the rows it found even while refusing the offset.
        if (!fake.dropContentRange) headers.set('Content-Range', `${range}/${totalText}`)
        const body = {
          code: 'PGRST103',
          details: `An offset of ${offset} was requested, but there are only ${total} rows.`,
          hint: null,
          message: 'Requested range not satisfiable',
        }
        return new Response(JSON.stringify(body), { status: 416, headers })
      }

      if (request.headers.get('accept')?.includes('application/vnd.pgrst.object')) {
        if (page.length !== 1) {
          const body = {
            code: 'PGRST116',
            details: `The result contains ${page.length} rows`,
            hint: null,
            message: 'Cannot coerce the result to a single JSON object',
          }
          return new Response(JSON.stringify(body), { status: 406, headers })
        }
        if (!fake.dropContentRange) headers.set('Content-Range', `0-0/${totalText}`)
        return new Response(JSON.stringify({ id: page[0] }), { status: 200, headers })
      }

      if (!fake.dropContentRange) headers.set('Content-Range', `${range}/${totalText}`)
      const partial = total !== null && total > 0 && (offset > 0 || offset + page.length < total)
      const body = method === 'HEAD' ? null : JSON.stringify(page.map((id) => ({ id })))
      return new Response(body, { status: partial ? 206 : 200, headers })
    },
  }
  return fake
}

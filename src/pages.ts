import { AllRowsError } from './errors'

/** A column name, or several columns with a direction each. Use a unique column, or end with one. */
export type OrderBy = string | ReadonlyArray<{ column: string; ascending?: boolean }>

export interface FetchAllOptions {
  /** The order rows are read in. Required: paging without a stable order skips and repeats rows. */
  orderBy: OrderBy
  /** Rows to ask for per request. Default 1000. The server may return fewer; that is handled. */
  pageSize?: number
  /** Safety stop: reading more rows than this throws `MAX_ROWS_EXCEEDED`. Default: no limit. */
  maxRows?: number
  /** Cancels the run. */
  signal?: AbortSignal
}

/** The row type of the query a build function returns. */
export type RowOf<Q> =
  Q extends PromiseLike<{ data: infer D }> ? (NonNullable<D> extends ReadonlyArray<infer R> ? R : never) : never

const DEFAULT_PAGE_SIZE = 1000

interface Settings {
  order: Array<{ column: string; ascending: boolean }>
  pageSize: number
  maxRows: number | undefined
  signal: AbortSignal | undefined
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}

function readOptions(options: FetchAllOptions): Settings {
  const orderBy: OrderBy | undefined = options?.orderBy
  const order =
    typeof orderBy === 'string'
      ? [{ column: orderBy, ascending: true }]
      : Array.isArray(orderBy)
        ? orderBy.map((entry) => ({ column: entry?.column, ascending: entry?.ascending ?? true }))
        : []
  if (order.length === 0 || order.some((entry) => typeof entry.column !== 'string' || entry.column === '')) {
    throw new AllRowsError(
      'MISSING_ORDER_BY',
      "orderBy is required, for example { orderBy: 'id' }. Without a stable order, paging can skip or repeat rows.",
    )
  }

  const pageSize = options.pageSize ?? DEFAULT_PAGE_SIZE
  if (!isPositiveInteger(pageSize)) {
    throw new AllRowsError('BAD_OPTION', `pageSize must be a positive whole number, got ${String(pageSize)}.`)
  }
  const maxRows = options.maxRows
  if (maxRows !== undefined && !isPositiveInteger(maxRows)) {
    throw new AllRowsError('BAD_OPTION', `maxRows must be a positive whole number, got ${String(maxRows)}.`)
  }
  return { order, pageSize, maxRows, signal: options.signal }
}

function notAList(cause?: unknown): AllRowsError {
  return new AllRowsError(
    'NOT_A_LIST',
    'The function must return a query that yields a list of rows, such as supabase.from(...).select(...) or ' +
      'supabase.rpc(...). Queries ending in .single(), .maybeSingle() or .csv() cannot be paged.',
    { cause },
  )
}

function pageFailed(from: number, cause: unknown): AllRowsError {
  const error = cause as { message?: unknown; code?: unknown } | null | undefined
  // PostgREST's code for "JSON object requested, but the result is not exactly one row".
  if (error?.code === 'PGRST116') return notAList(cause)

  const reason = typeof error?.message === 'string' && error.message !== '' ? error.message : 'unknown error'
  // PostgREST's code for "the offset is past the total", which it can only say when a count was asked for.
  const hint =
    error?.code === 'PGRST103'
      ? ' The query carries a count option, and the server compared the page offset with that count.' +
        ' Remove the count from the query you pass in.'
      : ''
  return new AllRowsError(
    'PAGE_FAILED',
    `The page starting at row ${from} failed: ${reason}.${hint} No rows are returned from a run that failed.`,
    { cause },
  )
}

/**
 * Reads every row of a query, one page at a time.
 *
 * `build` is called once per page and must return a fresh supabase-js query each
 * time (queries can only be run once). Do not add `.order()`, `.range()` or
 * `.limit()` to it yourself.
 *
 * Any failure throws; a run never ends early as if it were complete.
 */
export async function* pages<Q>(build: () => Q, options: FetchAllOptions): AsyncGenerator<RowOf<Q>[], void, void> {
  const { order, pageSize, maxRows, signal } = readOptions(options)

  // The next page starts at the number of rows received so far, never at a
  // multiple of pageSize: the server's cap may be lower than pageSize.
  let from = 0
  while (true) {
    signal?.throwIfAborted()

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let query: any = build()
    if (typeof query?.order !== 'function' || typeof query?.range !== 'function') throw notAList()
    for (const { column, ascending } of order) query = query.order(column, { ascending })
    if (signal && typeof query.abortSignal === 'function') query = query.abortSignal(signal)

    let result: { data?: unknown; error?: unknown } | null | undefined
    try {
      result = await query.range(from, from + pageSize - 1)
    } catch (cause) {
      // Queries built with .throwOnError() reject instead of returning an error.
      throw pageFailed(from, cause)
    }
    if (result?.error) throw pageFailed(from, result.error)

    const data = result?.data
    if (!Array.isArray(data)) throw notAList()
    // Only an empty page proves the end. A short page does not: the server cap can shorten any page.
    if (data.length === 0) return

    from += data.length
    if (maxRows !== undefined && from > maxRows) {
      throw new AllRowsError(
        'MAX_ROWS_EXCEEDED',
        `The query has more than maxRows (${maxRows}) rows. Nothing is returned.`,
      )
    }
    yield data as RowOf<Q>[]
  }
}

/** Returns every row of a query. See `pages` for the rules the query must follow. */
export async function fetchAll<Q>(build: () => Q, options: FetchAllOptions): Promise<RowOf<Q>[]> {
  const rows: RowOf<Q>[] = []
  for await (const page of pages(build, options)) {
    for (const row of page) rows.push(row)
  }
  return rows
}

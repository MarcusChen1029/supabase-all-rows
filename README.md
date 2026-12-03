# supabase-all-rows

Supabase returns at most 1,000 rows per request (the "max rows" setting of your project).
If your query matches more, you get the first 1,000 with status 200 and no error. Nothing
tells you the rest is missing, so the bug shows up later as totals that are too low or
records that "disappeared".

This package gives you two things:

- **`fetchAll`** reads every row of a query, page by page.
- **`guardFetch`** tells you when any query in your app was cut off, including the ones
  you forgot about.

It has no dependencies and works with `@supabase/supabase-js` v2.

## Install

```
npm install supabase-all-rows
```

## Read every row

```ts
import { fetchAll } from 'supabase-all-rows'

const rows = await fetchAll(
  () => supabase.from('deadlines').select('*').eq('year', 2027),
  { orderBy: 'id' })
```

You pass a function that builds the query, because a supabase-js query can only be run
once and `fetchAll` needs a fresh one for each page. The rows keep the type of your query.

For a table too big to hold in memory, read it one page at a time:

```ts
import { pages } from 'supabase-all-rows'

for await (const page of pages(() => supabase.from('events').select('*'), { orderBy: 'id' })) {
  // page is an array of rows
}
```

Both work for tables, views and `supabase.rpc(...)` calls that return rows.

### Options

| Option | Default | What it does |
|---|---|---|
| `orderBy` | required | The column to read in order of: `'id'`, or a list such as `[{ column: 'created_at', ascending: false }, { column: 'id' }]`. Use a unique column, or end the list with one. |
| `pageSize` | `1000` | Rows to ask for per request. If your project's limit is lower, pages are simply shorter; no rows are skipped. |
| `maxRows` | none | A safety stop. Reading more rows than this throws instead of returning. |
| `signal` | none | An `AbortSignal` that cancels the run. |

`fetchAll` never returns part of a result. If any page fails it throws an `AllRowsError`
whose `code` says why, with the server's error as `cause`:

| `code` | Meaning |
|---|---|
| `MISSING_ORDER_BY` | No `orderBy` was given. |
| `BAD_OPTION` | An option has a value that cannot be used. |
| `NOT_A_LIST` | The query does not return a list of rows (it ends in `.single()`, `.maybeSingle()` or `.csv()`). |
| `PAGE_FAILED` | A request failed. |
| `MAX_ROWS_EXCEEDED` | The query has more rows than `maxRows`. |

## Find out when a query was cut off

```ts
import { guardFetch } from 'supabase-all-rows'

const supabase = createClient(url, key, {
  global: { fetch: guardFetch({ onCutOff: 'warn' }) },
})
```

From then on, every read that the server cut short logs a warning that names the table:

```
[supabase-all-rows] /rest/v1/deadlines was cut off at the server's row limit: received 1000 rows, the server reports 2400. Use fetchAll() to read every row, or add .range() or .limit() if a part is what you want.
```

Your queries return the same rows, status and count as before; the guard only watches.

### Options

| Option | Default | What it does |
|---|---|---|
| `onCutOff` | `'warn'` | `'warn'` logs with `console.warn`. `'throw'` makes the query fail: supabase-js returns an `error` with code `CUT_OFF` (or throws it, if you use `.throwOnError()`). It only fails a query when the guard is certain; when it is guessing, it warns instead. A function receives a report object, for your own logging. |
| `check` | `'exact'` | How the guard decides. See below. |
| `limit` | none | Only for `check: 'fast'`, where it is required: your project's max rows setting. |
| `restPath` | `'/rest/v1/'` | Where the REST API lives in the URL. Use `'/'` for a plain PostgREST server. |
| `fetch` | global `fetch` | The `fetch` to wrap, if you already use a custom one. |

The report passed to an `onCutOff` function:

```ts
{
  path: '/rest/v1/deadlines', // never the query string, so no filter values or keys
  kind: 'table',              // or 'rpc'
  received: 1000,             // rows in the response
  total: 2400,                // the server's count if it sent one, else null
  certain: true,              // false when the guard could be wrong
}
```

Above the row limit the server's count is an estimate. Read `total` as "more than you
got", not as the exact size.

### What it watches

- `GET` requests to tables and views, and RPC calls by `GET` or `POST`.
- It skips reads you bounded yourself with `.range()` or `.limit()`, and `.single()`
  reads. So `fetchAll`'s own pages never set it off. (`.maybeSingle()` is sent as an
  ordinary list read, so it is watched like one.)
- A function called through `rpc` still runs once. The count is taken from its result,
  inside the same request.
- Everything else (writes, `HEAD` requests, auth, storage) passes through untouched.

### How the guard knows

A cut-off response looks exactly like a complete one: same status, and a `Content-Range`
header such as `0-999/*` either way. The guard has two ways to tell them apart.

**`check: 'exact'` (default).** The guard adds `Prefer: count=estimated` to each read it
watches. The server then also reports how many rows the query matches: an exact count up
to the row limit, and the query planner's estimate above it. If that number differs from
the rows returned, the result was cut off. The guard removes the count from the response
again, so your code sees no difference. The cost is one count per unbounded read, run by
the database as part of the same request.

**`check: 'fast'`.** No extra work for the database. The guard reports a read as
"probably cut off" when it returned exactly `limit` rows. You must pass `limit` yourself,
equal to your project's max rows setting; there is no default, because a wrong value
would miss cut-offs without a sound. It also raises a false alarm when a result really
has exactly that many rows. Reports in this mode have `certain: false`, and
`onCutOff: 'throw'` is not allowed with it: a guess must not fail a query.

If your own query asks for a count (`select('*', { count: 'exact' })`), the guard uses
that count and adds nothing. A `planned` count is only the database's guess, so a report
based on one has `certain: false`.

## Limits

- **Rows can repeat or be skipped if the table changes while `fetchAll` runs**, or if
  `orderBy` is not unique. Pages are read by position, so a row inserted or deleted
  earlier in the order shifts the rest. Order by a unique column, and if you need an
  exact snapshot, read from a table nobody is writing to.
- **Leave `.order()`, `.range()`, `.limit()` and the `count` option out of the query you
  pass to `fetchAll`.** It adds the order and the range itself. With a `count`, the
  server can refuse a page (error `PGRST103`), and `fetchAll` then throws.
- **`fetchAll` makes one request more than the data needs.** Only an empty page proves
  the end, because the server may shorten any page.
- **The guard only sees requests made through the client you gave it to.** Give it to
  every client you create, in the browser and on the server.
- **The guard watches reads only**, and only for the row limit. It does not check
  nested (embedded) resources inside a row.
- **An `onCutOff` function that throws** makes the request fail, and supabase-js may
  then retry it. Prefer `onCutOff: 'throw'` to fail a query.

## Tested with

- Node.js 20 and 24.
- `@supabase/supabase-js` 2.39.6 to 2.120.0. Both ends run in CI. On older 2.x releases
  the unit tests still pass at run time (checked back to 2.0.0), but the row types of a
  typed client did not come through in the type test before 2.39.6.
- PostgREST 16.6 on PostgreSQL 17: the test suite runs against a real server with the
  row limit set to 10. What that server does in each case is written down in
  [docs/postgrest-behaviour.md](docs/postgrest-behaviour.md).

The three basic table requests were also checked by hand on one hosted Supabase project
and gave the same answers (see the last section of that file). Hosted projects can run a
different PostgREST version than the one tested here.

## Development

```
npm install
npm test                  # unit tests
npm run env:up            # start Postgres and PostgREST in Docker
npm run test:integration  # the same behaviour against the real server
npm run env:down
```

This library was written with AI assistance (Claude) and is reviewed by its maintainers.

## Licence

MIT

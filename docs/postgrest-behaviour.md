# How PostgREST signals a cut-off result

Measured on 2026-12-03 against **PostgREST 16.6** with PostgreSQL 17.12, `db-max-rows = 10`,
using `scripts/probe.mjs` and the database in `test/integration/`. Everything this library
does rests on the facts below. Re-run the probe to check them on another version:

```
npm run env:up
node scripts/probe.mjs
```

**The guard's exact mode uses `Prefer: count=estimated`.** It was reliable in every case
measured, so the dearer `count=exact` is not needed.

## Answers

1. **Without a count, a cut-off result is `200` with total `*`.** `GET /items` (25 rows,
   cap 10) returns `200`, `Content-Range: 0-9/*` and 10 rows. A table that really has 10
   rows (`/ten`) returns exactly the same status and header. Nothing in the response tells
   the two apart.

2. **With `count=estimated`, "total is not equal to the rows received" is true for every
   cut-off read and false for every complete one.**

   | Read | Rows | Result | Cut off? |
   |---|---|---|---|
   | `/items` | 25 | `206`, `0-9/25` | yes |
   | `/items_view` (view) | 25 | `206`, `0-9/25` | yes |
   | `/rpc/list_items` by GET and by POST | 25 | `206`, `0-9/25` | yes |
   | `/stale` (never analysed; planner guesses 1270) | 25 | `206`, `0-9/1270` | yes |
   | `/grown` (statistics say 5) | 25 | `206`, `0-9/11` | yes |
   | `/ten` | 10 | `200`, `0-9/10` | no |
   | `/empty` | 0 | `200`, `*/0` | no |
   | `/items?id=lte.3` | 3 | `200`, `0-2/3` | no |

   Two things follow:

   - Above the cap the total is the planner's estimate, so it can be far from the real
     count (`1270` for 25 rows). It says "more than you got", not how many.
   - When the estimate is lower than the cap, PostgREST reports **cap + 1** (`11` here)
     instead of the estimate. So with `count=estimated` a cut-off read always carries a
     total larger than the rows received. `count=planned` does not do this: `/grown`
     returns `200`, `0-9/5` for a read that was cut off, so `planned` cannot be used.

3. Not needed: rule 2 held everywhere. For the record, `count=exact` gives the true total
   in every case (`0-9/25` for `/stale`).

4. **An empty result has `Content-Range: */*` without a count and `*/0` with one**,
   status `200`, body `[]`.

5. **A page past the end is `200`, `Content-Range: */*`, body `[]`** when no count is
   requested, for tables and for RPC, however far past the end the offset is. `pages`
   stops on that empty page.

   With a count requested the answer differs: an offset equal to the total returns `206`,
   `*/25` and `[]`, but an offset **greater** than the total returns `416` with error
   `PGRST103` ("Requested range not satisfiable"). With `count=planned` or
   `count=estimated` the total can be a low estimate, so the 416 can arrive while rows
   remain. `fetchAll` therefore reports any 416 as a failure and never as the end of the
   data.

## Other facts used

- `limit` and `offset` in the URL are honoured for RPC calls made by POST as well as GET.
- A request with `limit=5` and `count=estimated` returns `206`, `0-4/25`: a count on a
  bounded read reports the size of the whole result, so the guard must skip bounded reads
  instead of comparing their totals.
- A `Range: 0-4` request header bounds a read the same way as `limit=5`.
- A single-object read (`Accept: application/vnd.pgrst.object+json`) returns `0-0/*`.
- `HEAD` with a count returns the same status and `Content-Range` as `GET`, with no body.
- An error response (`404` for an unknown table) has no `Content-Range`.
- A function called with `count=estimated` runs once. `log_call` writes a row each time it
  runs; one call with the count added wrote one row. The integration tests check this.
- A function returning one value answers `200`, `0-0/*` (`0-0/1` with a count). A function
  returning nothing answers `204`, with the same `Content-Range`. A function returning one
  JSON array answers `0-0/*` too, whatever the length of the array: the server sees one
  value, so the guard does not report it and `fetchAll` cannot page it.
- When a count is requested the response also carries `Preference-Applied: count=estimated`.
  The guard leaves that header in place.

## Probe output

Columns: case, request, status, `Content-Range`, rows in the body.

```
table over cap, no count               | GET  /items                               | 200 | 0-9/*     | 10
table over cap, count=exact            | GET  /items                               | 206 | 0-9/25    | 10
table over cap, count=planned          | GET  /items                               | 206 | 0-9/25    | 10
table over cap, count=estimated        | GET  /items                               | 206 | 0-9/25    | 10
bounded by limit=5                     | GET  /items?limit=5                       | 200 | 0-4/*     | 5
bounded by limit=5, count=estimated    | GET  /items?limit=5                       | 206 | 0-4/25    | 5
bounded by Range: 0-4                  | GET  /items                               | 200 | 0-4/*     | 5
second page, limit=10&offset=10        | GET  /items?limit=10&offset=10            | 200 | 10-19/*   | 10
last page, limit=10&offset=20          | GET  /items?limit=10&offset=20            | 200 | 20-24/*   | 5
beyond the end, limit=10&offset=25     | GET  /items?limit=10&offset=25            | 200 | */*       | 0
beyond the end, limit=10&offset=40     | GET  /items?limit=10&offset=40            | 200 | */*       | 0
beyond the end, count=exact            | GET  /items?limit=10&offset=25            | 206 | */25      | 0
past the end by one, count=exact       | GET  /items?limit=10&offset=26            | 416 | */25      | object(code,details,hint,message)
Range: 30-39 past the end              | GET  /items                               | 200 | */*       | 0
Range: 30-39 past the end, exact       | GET  /items                               | 416 | */25      | object(code,details,hint,message)
exactly the cap                        | GET  /ten                                 | 200 | 0-9/*     | 10
exactly the cap, count=estimated       | GET  /ten                                 | 200 | 0-9/10    | 10
exactly the cap, count=exact           | GET  /ten                                 | 200 | 0-9/10    | 10
empty                                  | GET  /empty                               | 200 | */*       | 0
empty, count=estimated                 | GET  /empty                               | 200 | */0       | 0
empty, count=exact                     | GET  /empty                               | 200 | */0       | 0
stale statistics, count=estimated      | GET  /stale                               | 206 | 0-9/1270  | 10
stale statistics, count=planned        | GET  /stale                               | 206 | 0-9/1270  | 10
stale statistics, count=exact          | GET  /stale                               | 206 | 0-9/25    | 10
statistics say 5, count=planned        | GET  /grown                               | 200 | 0-9/5     | 10
statistics say 5, count=estimated      | GET  /grown                               | 206 | 0-9/11    | 10
statistics say 5, filter, estimated    | GET  /grown?id=gt.3                       | 206 | 0-9/11    | 10
view, no count                         | GET  /items_view                          | 200 | 0-9/*     | 10
view, count=estimated                  | GET  /items_view                          | 206 | 0-9/25    | 10
view, count=exact                      | GET  /items_view                          | 206 | 0-9/25    | 10
RPC by GET                             | GET  /rpc/list_items                      | 200 | 0-9/*     | 10
RPC by GET, count=estimated            | GET  /rpc/list_items                      | 206 | 0-9/25    | 10
RPC by GET, count=exact                | GET  /rpc/list_items                      | 206 | 0-9/25    | 10
RPC by POST                            | POST /rpc/list_items                      | 200 | 0-9/*     | 10
RPC by POST, count=estimated           | POST /rpc/list_items                      | 206 | 0-9/25    | 10
RPC by POST, count=exact               | POST /rpc/list_items                      | 206 | 0-9/25    | 10
RPC by POST, limit=10&offset=20        | POST /rpc/list_items?limit=10&offset=20   | 200 | 20-24/*   | 5
RPC by POST, beyond the end            | POST /rpc/list_items?limit=10&offset=25   | 200 | */*       | 0
filtered to 3 rows, count=estimated    | GET  /items?id=lte.3                      | 200 | 0-2/3     | 3
single object                          | GET  /items?id=eq.1                       | 200 | 0-0/*     | object(id,label)
HEAD, count=exact                      | HEAD /items                               | 206 | 0-9/25    | no body
unknown table                          | GET  /nope                                | 404 | (none)    | object(code,details,hint,message)
```

## Hosted Supabase

Checked on 2026-12-03 against one hosted project (Postgres 17, the default row limit of
1,000), with three read-only GETs to one table that holds about 2,500 rows, using the
project's publishable key:

```
request                  | status | Content-Range | Preference-Applied | rows
plain                    | 200    | 0-999/*       | (none)             | 1000
Prefer: count=estimated  | 206    | 0-999/2595    | count=estimated    | 1000
?limit=5                 | 200    | 0-4/*         | (none)             | 5
```

This matches the local PostgREST 16.6 results above:

- Without a count, a cut-off result is a plain `200` with `/*`: nothing in it says rows
  are missing.
- With `count=estimated`, the cut-off result is a `206` and the total is larger than the
  rows received. The total here is the planner's estimate, not an exact count.
- A request with its own `limit` is answered as asked.

What this does not cover: only one project was checked, its PostgREST version was not
read, and only the three requests above were sent. RPC calls, views, empty tables and
stale statistics were measured on the local server only. Hosted projects can run a
different PostgREST version than the one measured here.

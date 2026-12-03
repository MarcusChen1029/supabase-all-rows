import { createClient } from '@supabase/supabase-js'
import { beforeEach, expect, test, vi, type MockInstance } from 'vitest'
import { fetchAll, guardFetch, type CutOffReport, type GuardOptions } from '../../src/index'
import { baseOptions } from '../helpers/client'
import { fakePostgrest, type Fake } from '../helpers/fakePostgrest'

let warn: MockInstance<typeof console.warn>
beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
})

const db = (f: Fake, g: GuardOptions) =>
  createClient('http://localhost', 'anon', {
    ...baseOptions,
    global: { fetch: guardFetch({ fetch: f.fetch, ...g }) },
  })

const ITEMS = 'http://localhost/rest/v1/items'

test('exact mode reports a cut-off table read and leaves the result alone', async () => {
  const f = fakePostgrest({ rows: 2002, maxRows: 1000 })
  const seen: CutOffReport[] = []
  const r = await db(f, { onCutOff: (x) => seen.push(x) }).from('items').select('*')
  expect(seen).toEqual([{ path: '/rest/v1/items', kind: 'table', received: 1000, total: 2002, certain: true }])
  expect(r.data).toHaveLength(1000)
  expect(r.status).toBe(200)
  expect(r.count).toBeNull()
  expect(f.calls[0]!.prefer).toContain('count=estimated')
})

test.each([2002, 1000, 321, 0])(
  'a table of %s rows gets the same response with the guard as without it',
  async (rows) => {
    const plain = await fakePostgrest({ rows, maxRows: 1000 }).fetch(ITEMS)
    const guarded = await guardFetch({ fetch: fakePostgrest({ rows, maxRows: 1000 }).fetch, onCutOff: () => {} })(ITEMS)
    expect(guarded.status).toBe(plain.status)
    expect(guarded.headers.get('content-range')).toBe(plain.headers.get('content-range'))
    expect(await guarded.text()).toBe(await plain.text())
  },
)

test('default action is one console warning naming the path and both numbers', async () => {
  await db(fakePostgrest({ rows: 2002, maxRows: 1000 }), {}).from('items').select('*')
  expect(warn).toHaveBeenCalledTimes(1)
  expect(warn.mock.calls[0]![0]).toMatch(/\[supabase-all-rows\].*\/rest\/v1\/items.*1000.*2002/)
})

test.each([321, 1000, 0])('complete result of %s rows is silent', async (rows) => {
  await db(fakePostgrest({ rows, maxRows: 1000 }), {}).from('items').select('*')
  expect(warn).not.toHaveBeenCalled()
})

test('a planner estimate below the rows received still reports: the server answers cap + 1', async () => {
  const seen: CutOffReport[] = []
  await db(fakePostgrest({ rows: 2002, maxRows: 1000, estimate: 500 }), { onCutOff: (x) => seen.push(x) })
    .from('items')
    .select('*')
  expect(seen).toEqual([{ path: '/rest/v1/items', kind: 'table', received: 1000, total: 1001, certain: true }])
})

test('a total below the rows received reports with total null', async () => {
  // Not seen from PostgREST 16 with count=estimated, but a different server version might send it.
  const inner = async () =>
    new Response('[]', { status: 200, headers: { 'Content-Range': '0-999/500' } })
  const seen: CutOffReport[] = []
  await guardFetch({ fetch: inner, onCutOff: (x) => seen.push(x) })(ITEMS)
  expect(seen).toEqual([{ path: '/rest/v1/items', kind: 'table', received: 1000, total: null, certain: true }])
})

test('bounded and single-row reads are skipped', async () => {
  const f = fakePostgrest({ rows: 2002, maxRows: 1000 })
  const c = db(f, {})
  await c.from('items').select('*').limit(10)
  await c.from('items').select('*').range(0, 9)
  await c.from('items').select('*').eq('id', 1).single()
  expect(warn).not.toHaveBeenCalled()
  expect(f.calls).toHaveLength(3)
  expect(f.calls.every((x) => !x.prefer?.includes('count=estimated'))).toBe(true)
})

test('a read bounded by a Range header is skipped', async () => {
  const f = fakePostgrest({ rows: 2002, maxRows: 1000 })
  await guardFetch({ fetch: f.fetch })(ITEMS, { headers: { Range: '0-4' } })
  expect(warn).not.toHaveBeenCalled()
  expect(f.calls[0]!.prefer).toBeNull()
})

test("the caller's own count is respected and left visible", async () => {
  const f = fakePostgrest({ rows: 2002, maxRows: 1000 })
  const r = await db(f, {}).from('items').select('*', { count: 'exact' })
  expect(r.count).toBe(2002)
  expect(f.calls[0]!.prefer).not.toContain('estimated')
  expect(warn).toHaveBeenCalledTimes(1)
})

test("a caller's planned count is only an estimate, so the report is not certain", async () => {
  // 3 rows, nothing cut off, but the planner thinks there are 5.
  const f = fakePostgrest({ rows: 3, maxRows: 1000, estimate: 5 })
  const seen: CutOffReport[] = []
  await db(f, { onCutOff: (x) => seen.push(x) }).from('items').select('*', { count: 'planned' })
  expect(seen).toEqual([{ path: '/rest/v1/items', kind: 'table', received: 3, total: 5, certain: false }])
})

test('other Prefer values are kept when the count is added', async () => {
  const f = fakePostgrest({ rows: 5, maxRows: 1000 })
  await guardFetch({ fetch: f.fetch })(ITEMS, { headers: { Prefer: 'timezone=UTC' } })
  expect(f.calls[0]!.prefer).toBe('timezone=UTC,count=estimated')
})

test("'throw' fails the query once, with an error the client returns", async () => {
  const f = fakePostgrest({ rows: 2002, maxRows: 1000 })
  const r = await db(f, { onCutOff: 'throw' }).from('items').select('*')
  expect(r.data).toBeNull()
  expect(r.error?.message).toMatch(/cut off/i)
  expect(r.error?.code).toBe('CUT_OFF')
  // A rejected fetch would be retried by supabase-js; the query must be sent once only.
  expect(f.calls).toHaveLength(1)
})

test("'throw' makes a query built with throwOnError() throw", async () => {
  const f = fakePostgrest({ rows: 2002, maxRows: 1000 })
  await expect(db(f, { onCutOff: 'throw' }).from('items').select('*').throwOnError()).rejects.toMatchObject({
    code: 'CUT_OFF',
  })
})

test("'throw' leaves complete results alone", async () => {
  const r = await db(fakePostgrest({ rows: 321, maxRows: 1000 }), { onCutOff: 'throw' }).from('items').select('*')
  expect(r.error).toBeNull()
  expect(r.data).toHaveLength(321)
})

test("'throw' does not fail a query the guard is only guessing about", async () => {
  // 3 rows, nothing cut off, but the planner thinks there are 5.
  const f = fakePostgrest({ rows: 3, maxRows: 1000, estimate: 5 })
  const r = await db(f, { onCutOff: 'throw' }).from('items').select('*', { count: 'planned' })
  expect(r.error).toBeNull()
  expect(r.data).toHaveLength(3)
  expect(warn).toHaveBeenCalledTimes(1)
  expect(warn.mock.calls[0]![0]).toMatch(/may have been cut off/)
})

test("'throw' cannot be combined with fast mode, which is never certain", () => {
  expect(() => guardFetch({ check: 'fast', limit: 1000, onCutOff: 'throw' })).toThrow(
    expect.objectContaining({ code: 'BAD_OPTION' }),
  )
})

test('an error thrown by the onCutOff function rejects the fetch', async () => {
  const g = guardFetch({
    fetch: fakePostgrest({ rows: 2002, maxRows: 1000 }).fetch,
    onCutOff: () => {
      throw new Error('mine')
    },
  })
  await expect(g(ITEMS)).rejects.toThrow('mine')
})

test('RPC by POST is watched', async () => {
  const seen: CutOffReport[] = []
  await db(fakePostgrest({ rows: 2002, maxRows: 1000 }), { onCutOff: (x) => seen.push(x) }).rpc('list_items')
  expect(seen[0]).toMatchObject({ path: '/rest/v1/rpc/list_items', kind: 'rpc', received: 1000, total: 2002 })
})

test('RPC by GET is watched', async () => {
  const seen: CutOffReport[] = []
  // Sent with plain fetch: older supabase-js versions cannot call a function by GET.
  await guardFetch({ fetch: fakePostgrest({ rows: 2002, maxRows: 1000 }).fetch, onCutOff: (x) => seen.push(x) })(
    'http://localhost/rest/v1/rpc/list_items',
  )
  expect(seen[0]).toMatchObject({ path: '/rest/v1/rpc/list_items', kind: 'rpc', received: 1000, total: 2002 })
})

test('writes, HEAD and non-REST URLs pass through', async () => {
  const f = fakePostgrest({ rows: 2002, maxRows: 1000 })
  const c = db(f, {})
  await c.from('items').insert({ id: 9999 })
  await c.from('items').select('*', { head: true, count: 'exact' })
  await guardFetch({ fetch: f.fetch })('http://localhost/auth/v1/user')
  await guardFetch({ fetch: f.fetch })('http://localhost/rest/v1/')
  expect(warn).not.toHaveBeenCalled()
  expect(f.calls).toHaveLength(4)
  expect(f.calls.every((x) => !x.prefer?.includes('count=estimated'))).toBe(true)
})

test('fast mode', async () => {
  const seen: CutOffReport[] = []
  const g = { check: 'fast', limit: 1000, onCutOff: (x: CutOffReport) => seen.push(x) } as const
  const f = fakePostgrest({ rows: 2002, maxRows: 1000 })
  await db(f, g).from('items').select('*')
  expect(seen).toEqual([{ path: '/rest/v1/items', kind: 'table', received: 1000, total: null, certain: false }])
  expect(f.calls[0]!.prefer ?? '').not.toContain('count=')
  await db(fakePostgrest({ rows: 999, maxRows: 1000 }), g).from('items').select('*')
  expect(seen).toHaveLength(1)
})

test('fast mode warns that the result may have been cut off', async () => {
  await db(fakePostgrest({ rows: 2002, maxRows: 1000 }), { check: 'fast', limit: 1000 }).from('items').select('*')
  expect(warn).toHaveBeenCalledTimes(1)
  expect(warn.mock.calls[0]![0]).toMatch(/\[supabase-all-rows\].*\/rest\/v1\/items.*may.*1000/)
})

test('fast mode without limit is rejected', () => {
  expect(() => guardFetch({ check: 'fast' } as any)).toThrow(expect.objectContaining({ code: 'BAD_OPTION' }))
})

test.each([{ check: 'fast', limit: 0 }, { check: 'fast', limit: 1.5 }, { check: 'sometimes' }, { onCutOff: 'shout' }])(
  'options %j are rejected',
  (options) => {
    expect(() => guardFetch(options as any)).toThrow(expect.objectContaining({ code: 'BAD_OPTION' }))
  },
)

test('Request, URL and string inputs, and every header form, behave the same', async () => {
  const u = 'http://localhost/rest/v1/items?select=*'
  for (const input of [u, new URL(u), new Request(u)]) {
    for (const headers of [undefined, { Accept: 'application/json' }, [['Accept', 'application/json']], new Headers()]) {
      const seen: CutOffReport[] = []
      const f = fakePostgrest({ rows: 2002, maxRows: 1000 })
      await guardFetch({ fetch: f.fetch, onCutOff: (x) => seen.push(x) })(input, { headers } as RequestInit)
      expect(seen).toHaveLength(1)
      expect(f.calls[0]!.prefer).toBe('count=estimated')
    }
  }
})

test('headers and method carried by a Request object are honoured', async () => {
  const f = fakePostgrest({ rows: 2002, maxRows: 1000 })
  const g = guardFetch({ fetch: f.fetch })
  await g(new Request(ITEMS, { headers: { Range: '0-4' } }))
  await g(new Request(ITEMS, { method: 'POST', body: '{}' }))
  expect(warn).not.toHaveBeenCalled()
  expect(f.calls.every((x) => x.prefer === null)).toBe(true)
})

test('error statuses and a missing Content-Range are passed through silently', async () => {
  const f = fakePostgrest({ rows: 2002, maxRows: 1000 })
  const g = guardFetch({ fetch: f.fetch, onCutOff: 'throw' })
  f.failNext(401, { message: 'no' })
  expect((await g(ITEMS)).status).toBe(401)
  f.dropContentRange = true
  expect((await g(ITEMS)).ok).toBe(true)
})

test('a URL that cannot be parsed is passed straight to the inner fetch', async () => {
  const inner = vi.fn(async () => new Response('[]'))
  const init = { headers: { Accept: 'application/json' } }
  await guardFetch({ fetch: inner })('not a url', init)
  expect(inner).toHaveBeenCalledWith('not a url', init)
})

test('restPath lets plain PostgREST be watched', async () => {
  const seen: CutOffReport[] = []
  await guardFetch({
    fetch: fakePostgrest({ rows: 25, maxRows: 10 }).fetch,
    restPath: '/',
    onCutOff: (x) => seen.push(x),
  })('http://localhost:3000/items')
  expect(seen[0]).toMatchObject({ path: '/items', received: 10, total: 25 })
})

test('restPath works without its trailing slash', async () => {
  const seen: CutOffReport[] = []
  const f = fakePostgrest({ rows: 2002, maxRows: 1000 })
  const g = guardFetch({ fetch: f.fetch, restPath: '/rest/v1', onCutOff: (x) => seen.push(x) })
  await g('http://localhost/rest/v1/rpc/list_items', { method: 'POST', body: '{}' })
  expect(seen[0]).toMatchObject({ kind: 'rpc' })
})

test('filter values never reach the warning', async () => {
  await guardFetch({ fetch: fakePostgrest({ rows: 2002, maxRows: 1000 }).fetch })(
    'http://localhost/rest/v1/items?email=eq.a%40b.c',
  )
  expect(warn).toHaveBeenCalledTimes(1)
  expect(JSON.stringify(warn.mock.calls)).not.toMatch(/a@b\.c|a%40b\.c|email/)
})

test("filter values never reach the 'throw' error", async () => {
  const g = guardFetch({ fetch: fakePostgrest({ rows: 2002, maxRows: 1000 }).fetch, onCutOff: 'throw' })
  const body = await (await g('http://localhost/rest/v1/items?email=eq.a%40b.c')).text()
  expect(body).toMatch(/cut off/i)
  expect(body).not.toMatch(/a@b\.c|a%40b\.c|email/)
})

test('fetchAll through a guarded client reads every row and never triggers the guard', async () => {
  const f = fakePostgrest({ rows: 2002, maxRows: 1000 })
  const c = db(f, { onCutOff: 'throw' })
  const rows = await fetchAll(() => c.from('items').select('*'), { orderBy: 'id' })
  expect(rows).toHaveLength(2002)
  expect(f.calls.every((x) => x.prefer === null)).toBe(true)
})

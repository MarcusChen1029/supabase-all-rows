import { createClient } from '@supabase/supabase-js'
import { expect, expectTypeOf, test } from 'vitest'
import { fetchAll, pages, type FetchAllOptions } from '../../src/index'
import { baseOptions } from '../helpers/client'
import { fakePostgrest, type Fake } from '../helpers/fakePostgrest'

const clientOptions = (f: Fake) => ({ ...baseOptions, global: { fetch: f.fetch } })
const db = (f: Fake) => createClient('http://localhost', 'anon', clientOptions(f))

const offsets = (f: Fake) => f.calls.map((c) => Number(c.url.searchParams.get('offset') ?? 0))
const all = (f: Fake, o: Partial<FetchAllOptions> = {}) =>
  fetchAll(() => db(f).from('items').select('*'), { orderBy: 'id', ...o })

test('returns every row past the server cap', async () => {
  const f = fakePostgrest({ rows: 2002, maxRows: 1000 })
  const rows = await all(f)
  expect(rows.map((r) => r.id)).toEqual(Array.from({ length: 2002 }, (_, i) => i + 1))
  expect(offsets(f)).toEqual([0, 1000, 2000, 2002])
})

test('advances by rows received when the cap is below the page size', async () => {
  const f = fakePostgrest({ rows: 25, maxRows: 10 })
  expect(await all(f)).toHaveLength(25)
  expect(offsets(f)).toEqual([0, 10, 20, 25])
})

test('table size an exact multiple of the cap', async () => {
  const f = fakePostgrest({ rows: 2000, maxRows: 1000 })
  expect(await all(f)).toHaveLength(2000)
  expect(offsets(f)).toEqual([0, 1000, 2000])
})

test('asks for pageSize rows per request', async () => {
  const f = fakePostgrest({ rows: 25, maxRows: 1000 })
  expect(await all(f, { pageSize: 7 })).toHaveLength(25)
  expect(offsets(f)).toEqual([0, 7, 14, 21, 25])
  expect(f.calls.every((c) => c.url.searchParams.get('limit') === '7')).toBe(true)
})

test('empty table', async () => {
  const f = fakePostgrest({ rows: 0, maxRows: 1000 })
  expect(await all(f)).toEqual([])
  expect(f.calls).toHaveLength(1)
})

test('applies orderBy to every page', async () => {
  const f = fakePostgrest({ rows: 25, maxRows: 10 })
  await all(f, { orderBy: [{ column: 'year', ascending: false }, { column: 'id' }] })
  expect(f.calls).toHaveLength(4)
  expect(f.calls.every((c) => c.url.searchParams.get('order') === 'year.desc,id.asc')).toBe(true)
})

test('missing orderBy throws before any request', async () => {
  const f = fakePostgrest({ rows: 25, maxRows: 10 })
  await expect(fetchAll(() => db(f).from('items').select('*'), {} as any)).rejects.toMatchObject({
    code: 'MISSING_ORDER_BY',
  })
  expect(f.calls).toHaveLength(0)
})

test.each([[''], [[]], [[{ column: '' }]]])('orderBy %j counts as missing', async (orderBy) => {
  await expect(all(fakePostgrest({ rows: 1, maxRows: 10 }), { orderBy: orderBy as any })).rejects.toMatchObject({
    code: 'MISSING_ORDER_BY',
  })
})

test.each([0, -1, 1.5])('pageSize %s is rejected', async (pageSize) => {
  await expect(all(fakePostgrest({ rows: 1, maxRows: 10 }), { pageSize })).rejects.toMatchObject({
    code: 'BAD_OPTION',
  })
})

test.each([0, -1, 1.5, Number.NaN])('maxRows %s is rejected', async (maxRows) => {
  const f = fakePostgrest({ rows: 1, maxRows: 10 })
  await expect(all(f, { maxRows })).rejects.toMatchObject({ code: 'BAD_OPTION' })
  expect(f.calls).toHaveLength(0)
})

test('a failed page throws PAGE_FAILED and returns nothing', async () => {
  const f = fakePostgrest({ rows: 25, maxRows: 10 })
  f.failNext(500, { message: 'boom' }) // fails the first request
  await expect(all(f)).rejects.toMatchObject({ code: 'PAGE_FAILED', cause: { message: 'boom' } })
})

test('a page that fails part-way through throws instead of returning the first pages', async () => {
  const f = fakePostgrest({ rows: 25, maxRows: 10 })
  const got: number[] = []
  const run = async () => {
    for await (const p of pages(() => db(f).from('items').select('*'), { orderBy: 'id' })) {
      got.push(p.length)
      f.failNext(500, { message: 'boom' })
    }
  }
  await expect(run()).rejects.toMatchObject({ code: 'PAGE_FAILED' })
  expect(got).toEqual([10])
})

test('a query built with throwOnError() fails the same way', async () => {
  const f = fakePostgrest({ rows: 25, maxRows: 10 })
  f.failNext(500, { message: 'boom' })
  await expect(
    fetchAll(() => db(f).from('items').select('*').throwOnError(), { orderBy: 'id' }),
  ).rejects.toMatchObject({ code: 'PAGE_FAILED', cause: { message: 'boom' } })
})

test('a single-row query is NOT_A_LIST', async () => {
  const f = fakePostgrest({ rows: 25, maxRows: 10 })
  await expect(
    fetchAll(() => db(f).from('items').select('*').single() as any, { orderBy: 'id' }),
  ).rejects.toMatchObject({ code: 'NOT_A_LIST' })
})

test('a build function that returns no query is NOT_A_LIST', async () => {
  await expect(fetchAll(() => undefined as any, { orderBy: 'id' })).rejects.toMatchObject({ code: 'NOT_A_LIST' })
})

test('maxRows stops a runaway fetch', async () => {
  await expect(all(fakePostgrest({ rows: 25, maxRows: 10 }), { maxRows: 15 })).rejects.toMatchObject({
    code: 'MAX_ROWS_EXCEEDED',
  })
})

test('maxRows equal to the table size is not exceeded', async () => {
  expect(await all(fakePostgrest({ rows: 25, maxRows: 10 }), { maxRows: 25 })).toHaveLength(25)
})

test('an aborted signal rejects with its reason', async () => {
  const c = new AbortController()
  c.abort(new Error('stop'))
  const f = fakePostgrest({ rows: 25, maxRows: 10 })
  await expect(all(f, { signal: c.signal })).rejects.toThrow('stop')
  expect(f.calls).toHaveLength(0)
})

test('pages yields one array per request', async () => {
  const f = fakePostgrest({ rows: 25, maxRows: 10 })
  const sizes: number[] = []
  for await (const p of pages(() => db(f).from('items').select('*'), { orderBy: 'id' })) sizes.push(p.length)
  expect(sizes).toEqual([10, 10, 5])
})

test('works for RPC', async () => {
  const f = fakePostgrest({ rows: 25, maxRows: 10 })
  expect(await fetchAll(() => db(f).rpc('list_items'), { orderBy: 'id' })).toHaveLength(25)
  expect(f.calls.every((c) => c.method === 'POST' && c.url.pathname === '/rest/v1/rpc/list_items')).toBe(true)
})

test('rows added mid-run do not cause an endless loop', async () => {
  const f = fakePostgrest({ rows: 25, maxRows: 10 })
  const sizes: number[] = []
  for await (const p of pages(() => db(f).from('items').select('*'), { orderBy: 'id' })) {
    sizes.push(p.length)
    if (sizes.length === 1) f.setRows(30)
  }
  expect(sizes).toEqual([10, 10, 10])
})

test('a query that carries its own exact count still returns every row', async () => {
  const f = fakePostgrest({ rows: 25, maxRows: 10 })
  const rows = await fetchAll(() => db(f).from('items').select('*', { count: 'exact' }), { orderBy: 'id' })
  expect(rows).toHaveLength(25)
})

test('a 416 for a page past a low estimate is a failure, not the end of the data', async () => {
  // The planner thinks the table has 5 rows; it has 25. Page two starts at offset 10.
  const f = fakePostgrest({ rows: 25, maxRows: 10, estimate: 5 })
  await expect(
    fetchAll(() => db(f).from('items').select('*', { count: 'planned' }), { orderBy: 'id' }),
  ).rejects.toMatchObject({
    code: 'PAGE_FAILED',
    cause: { code: 'PGRST103' },
    // The error tells the caller what to change.
    message: expect.stringMatching(/Remove the count/),
  })
})

test('rows come back as an array', async () => {
  const rows = await all(fakePostgrest({ rows: 1, maxRows: 10 }))
  expectTypeOf(rows).toBeArray()
})

type Database = {
  public: {
    Tables: {
      items: {
        Row: { id: number; label: string }
        Insert: { id: number; label: string }
        Update: { id?: number; label?: string }
        Relationships: []
      }
    }
    Views: { [_ in never]: never }
    Functions: { [_ in never]: never }
    Enums: { [_ in never]: never }
    CompositeTypes: { [_ in never]: never }
  }
}

test('the row type of a typed client is carried through', async () => {
  const f = fakePostgrest({ rows: 3, maxRows: 10 })
  const typed = createClient<Database>('http://localhost', 'anon', clientOptions(f))
  const rows = await fetchAll(() => typed.from('items').select('id, label'), { orderBy: 'id' })
  expectTypeOf(rows).toEqualTypeOf<{ id: number; label: string }[]>()
  for await (const page of pages(() => typed.from('items').select('id'), { orderBy: 'id' })) {
    expectTypeOf(page).toEqualTypeOf<{ id: number }[]>()
  }
  expect(rows).toHaveLength(3)
})

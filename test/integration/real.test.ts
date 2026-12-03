/**
 * Runs against the real Postgres + PostgREST in docker-compose.yml (row cap 10).
 * Start it first: npm run env:up
 */
import { PostgrestClient } from '@supabase/postgrest-js'
import { beforeAll, describe, expect, test } from 'vitest'
import { fetchAll, guardFetch, type CutOffReport, type GuardOptions } from '../../src/index'
import { fakePostgrest, type FakeOptions } from '../helpers/fakePostgrest'

const BASE = process.env.POSTGREST_URL ?? 'http://localhost:54399'

/** A plain client, or with `g` one whose fetch is guarded. */
const pg = (g?: GuardOptions) =>
  new PostgrestClient(BASE, g ? { fetch: guardFetch({ restPath: '/', ...g }) } : {})

const oneTo25 = Array.from({ length: 25 }, (_, i) => i + 1)

beforeAll(async () => {
  try {
    await fetch(BASE)
  } catch {
    throw new Error(`No PostgREST at ${BASE}. Start the test database first: npm run env:up`)
  }
})

describe('fetchAll', () => {
  test.each(['items', 'items_view', 'stale', 'grown'])('returns all 25 rows of %s', async (name) => {
    const rows = await fetchAll(() => pg().from(name).select('*'), { orderBy: 'id' })
    expect(rows.map((r) => r.id)).toEqual(oneTo25)
  })

  test('returns rows in descending order when asked', async () => {
    const rows = await fetchAll(() => pg().from('items').select('id'), { orderBy: [{ column: 'id', ascending: false }] })
    expect(rows.map((r) => r.id)).toEqual([...oneTo25].reverse())
  })

  test('keeps the filters of the query', async () => {
    const rows = await fetchAll(() => pg().from('items').select('id').gt('id', 3), { orderBy: 'id' })
    expect(rows.map((r) => r.id)).toEqual(oneTo25.slice(3))
  })

  test('over RPC returns 25 rows', async () => {
    const rows = await fetchAll(() => pg().rpc('list_items'), { orderBy: 'id' })
    expect((rows as Array<{ id: number }>).map((r) => r.id)).toEqual(oneTo25)
  })

  test('on a table exactly at the cap, and on an empty one', async () => {
    expect(await fetchAll(() => pg().from('ten').select('*'), { orderBy: 'id' })).toHaveLength(10)
    expect(await fetchAll(() => pg().from('empty').select('*'), { orderBy: 'id' })).toEqual([])
  })

  test('works when the query carries its own exact count', async () => {
    const rows = await fetchAll(() => pg().from('items').select('*', { count: 'exact' }), { orderBy: 'id' })
    expect(rows).toHaveLength(25)
  })

  test('fails, and does not stop early, when a planned count is lower than the real one', async () => {
    await expect(
      fetchAll(() => pg().from('grown').select('*', { count: 'planned' }), { orderBy: 'id' }),
    ).rejects.toMatchObject({ code: 'PAGE_FAILED', cause: { code: 'PGRST103' } })
  })

  test('a table that does not exist is PAGE_FAILED', async () => {
    await expect(fetchAll(() => pg().from('nope').select('*'), { orderBy: 'id' })).rejects.toMatchObject({
      code: 'PAGE_FAILED',
    })
  })

  test('a single-row query is NOT_A_LIST', async () => {
    await expect(
      fetchAll(() => pg().from('items').select('*').single() as never, { orderBy: 'id' }),
    ).rejects.toMatchObject({ code: 'NOT_A_LIST' })
  })
})

describe('guardFetch, exact mode', () => {
  test.each([
    ['items', 25],
    ['items_view', 25],
    ['grown', 11], // statistics say 5, so the server answers cap + 1
  ])('reports %s as cut off', async (name, total) => {
    const seen: CutOffReport[] = []
    const r = await pg({ onCutOff: (x) => seen.push(x) }).from(name).select('*')
    expect(r.data).toHaveLength(10)
    expect(r.status).toBe(200)
    expect(r.count).toBeNull()
    expect(seen).toEqual([{ path: `/${name}`, kind: 'table', received: 10, total, certain: true }])
  })

  test('reports a table with no statistics as cut off, whatever the planner guesses', async () => {
    const seen: CutOffReport[] = []
    const r = await pg({ onCutOff: (x) => seen.push(x) }).from('stale').select('*')
    expect(r.data).toHaveLength(10)
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ received: 10, certain: true })
  })

  test('reports the RPC call as cut off', async () => {
    const seen: CutOffReport[] = []
    const r = await pg({ onCutOff: (x) => seen.push(x) }).rpc('list_items')
    expect(r.data).toHaveLength(10)
    expect(seen).toEqual([{ path: '/rpc/list_items', kind: 'rpc', received: 10, total: 25, certain: true }])
  })

  test.each(['ten', 'empty'])('is silent for %s', async (name) => {
    const seen: CutOffReport[] = []
    const r = await pg({ onCutOff: (x) => seen.push(x) }).from(name).select('*')
    expect(r.error).toBeNull()
    expect(seen).toEqual([])
  })

  test('is silent for a filter that matches fewer rows than the cap', async () => {
    const seen: CutOffReport[] = []
    const r = await pg({ onCutOff: (x) => seen.push(x) }).from('items').select('*').lte('id', 3)
    expect(r.data).toHaveLength(3)
    expect(seen).toEqual([])
  })

  test.each(['items', 'ten', 'empty', 'grown', 'rpc/list_items'])(
    'the response for /%s is the same with the guard as without it',
    async (name) => {
      const plain = await fetch(`${BASE}/${name}`)
      const guarded = await guardFetch({ restPath: '/', onCutOff: () => {} })(`${BASE}/${name}`)
      expect(guarded.status).toBe(plain.status)
      expect(guarded.headers.get('content-range')).toBe(plain.headers.get('content-range'))
      expect(await guarded.json()).toEqual(await plain.json())
    },
  )

  test("'throw' fails a cut-off query and leaves a complete one alone", async () => {
    const cut = await pg({ onCutOff: 'throw' }).from('items').select('*')
    expect(cut.data).toBeNull()
    expect(cut.error).toMatchObject({ code: 'CUT_OFF' })
    const whole = await pg({ onCutOff: 'throw' }).from('ten').select('*')
    expect(whole.error).toBeNull()
    expect(whole.data).toHaveLength(10)
  })
})

describe('guardFetch and functions that are not plain lists', () => {
  const callsNoted = async (note: string) => {
    const r = await pg().from('calls').select('id').eq('note', note)
    return r.data?.length
  }

  test('a function that writes runs once when the guard adds its count', async () => {
    const note = `guarded ${Date.now()} ${Math.random()}`
    const seen: CutOffReport[] = []
    const r = await pg({ onCutOff: (x) => seen.push(x) }).rpc('log_call', { note })
    expect(r.data).toHaveLength(10)
    expect(seen).toEqual([{ path: '/rpc/log_call', kind: 'rpc', received: 10, total: 25, certain: true }])
    expect(await callsNoted(note)).toBe(1)
  })

  test("under 'throw', a function that writes still runs once, and the call reports the cut-off", async () => {
    const note = `thrown ${Date.now()} ${Math.random()}`
    const r = await pg({ onCutOff: 'throw' }).rpc('log_call', { note })
    expect(r.error).toMatchObject({ code: 'CUT_OFF' })
    expect(await callsNoted(note)).toBe(1)
  })

  test('a function returning one value answers the same with the guard as without it', async () => {
    const seen: CutOffReport[] = []
    const guarded = await pg({ onCutOff: (x) => seen.push(x) }).rpc('add_one', { n: 1 })
    const plain = await pg().rpc('add_one', { n: 1 })
    expect(guarded).toEqual(plain)
    expect(guarded.data).toBe(2)
    expect(seen).toEqual([])
  })

  test('a function returning nothing answers the same with the guard as without it', async () => {
    const seen: CutOffReport[] = []
    const guarded = await pg({ onCutOff: (x) => seen.push(x) }).rpc('do_nothing')
    const plain = await pg().rpc('do_nothing')
    expect(guarded).toEqual(plain)
    expect(guarded.error).toBeNull()
    expect(guarded.status).toBe(204)
    expect(seen).toEqual([])
  })

  test('a function returning one JSON array is not reported, and fetchAll fails instead of looping', async () => {
    const seen: CutOffReport[] = []
    const r = await pg({ onCutOff: (x) => seen.push(x) }).rpc('json_list')
    expect(r.data).toHaveLength(25)
    expect(seen).toEqual([])
    // The server cannot order or page a single JSON value, so the first page is refused.
    await expect(fetchAll(() => pg().rpc('json_list'), { orderBy: 'id', maxRows: 1000 })).rejects.toMatchObject({
      code: 'PAGE_FAILED',
    })
  })

  test("'throw' leaves a complete read alone when its planned count is only a guess", async () => {
    // `stale` has no statistics, so the planner's count for these 3 rows is far off.
    const r = await pg({ onCutOff: 'throw' }).from('stale').select('*', { count: 'planned' }).lte('id', 3)
    expect(r.error).toBeNull()
    expect(r.data).toHaveLength(3)
  })
})

describe('guardFetch, fast mode', () => {
  test('with limit 10 reports items', async () => {
    const seen: CutOffReport[] = []
    await pg({ check: 'fast', limit: 10, onCutOff: (x) => seen.push(x) }).from('items').select('*')
    expect(seen).toEqual([{ path: '/items', kind: 'table', received: 10, total: null, certain: false }])
  })
})

test('fetchAll with the guard on does not trigger it', async () => {
  const seen: CutOffReport[] = []
  const client = pg({ onCutOff: (x) => seen.push(x) })
  const rows = await fetchAll(() => client.from('items').select('*'), { orderBy: 'id' })
  expect(rows).toHaveLength(25)
  expect(seen).toEqual([])
})

/**
 * The unit tests trust test/helpers/fakePostgrest.ts. This checks that the fake
 * answers like the real server, request by request.
 */
describe('the fake used by the unit tests answers like the real server', () => {
  const tables: Array<[string, FakeOptions]> = [
    ['items', { rows: 25, maxRows: 10 }],
    ['ten', { rows: 10, maxRows: 10 }],
    ['empty', { rows: 0, maxRows: 10, estimate: 1 }], // the planner never estimates zero rows
    ['grown', { rows: 25, maxRows: 10, estimate: 5 }], // analysed when it held 5 rows
  ]
  const requests: Array<[string, string, Record<string, string>]> = [
    ['plain', '', {}],
    ['count=exact', '', { Prefer: 'count=exact' }],
    ['count=planned', '', { Prefer: 'count=planned' }],
    ['count=estimated', '', { Prefer: 'count=estimated' }],
    ['limit=5', '?limit=5', {}],
    ['limit=5, count=estimated', '?limit=5', { Prefer: 'count=estimated' }],
    ['Range: 0-4', '', { Range: '0-4' }],
    ['second page', '?limit=10&offset=10', {}],
    ['second page, count=exact', '?limit=10&offset=10', { Prefer: 'count=exact' }],
    ['last page, count=exact', '?limit=10&offset=20', { Prefer: 'count=exact' }],
    ['offset 25', '?limit=10&offset=25', {}],
    ['offset 25, count=exact', '?limit=10&offset=25', { Prefer: 'count=exact' }],
    ['offset 26, count=exact', '?limit=10&offset=26', { Prefer: 'count=exact' }],
    ['offset 10, count=planned', '?limit=10&offset=10', { Prefer: 'count=planned' }],
  ]

  const summary = async (response: Response) => {
    const body: unknown = await response.json()
    return {
      status: response.status,
      contentRange: response.headers.get('content-range'),
      rows: Array.isArray(body) ? body.length : (body as { code?: string }).code,
    }
  }

  for (const [table, options] of tables) {
    test.each(requests)(`${table}: %s`, async (_name, query, headers) => {
      const real = await fetch(`${BASE}/${table}${query}`, { headers })
      const fake = await fakePostgrest(options).fetch(`http://localhost/rest/v1/${table}${query}`, { headers })
      expect(await summary(fake)).toEqual(await summary(real))
    })
  }
})

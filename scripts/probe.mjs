// Prints how a real PostgREST answers the requests this library depends on.
// Start the test environment first: npm run env:up
// Usage: node scripts/probe.mjs [base URL]

const base = process.argv[2] ?? 'http://localhost:54399'

const count = (value) => ({ Prefer: `count=${value}` })

const cases = [
  ['table over cap, no count', 'GET', '/items'],
  ['table over cap, count=exact', 'GET', '/items', count('exact')],
  ['table over cap, count=planned', 'GET', '/items', count('planned')],
  ['table over cap, count=estimated', 'GET', '/items', count('estimated')],
  ['bounded by limit=5', 'GET', '/items?limit=5'],
  ['bounded by limit=5, count=estimated', 'GET', '/items?limit=5', count('estimated')],
  ['bounded by Range: 0-4', 'GET', '/items', { Range: '0-4' }],
  ['second page, limit=10&offset=10', 'GET', '/items?limit=10&offset=10'],
  ['last page, limit=10&offset=20', 'GET', '/items?limit=10&offset=20'],
  ['beyond the end, limit=10&offset=25', 'GET', '/items?limit=10&offset=25'],
  ['beyond the end, limit=10&offset=40', 'GET', '/items?limit=10&offset=40'],
  ['beyond the end, count=exact', 'GET', '/items?limit=10&offset=25', count('exact')],
  ['past the end by one, count=exact', 'GET', '/items?limit=10&offset=26', count('exact')],
  ['Range: 30-39 past the end', 'GET', '/items', { Range: '30-39' }],
  ['Range: 30-39 past the end, exact', 'GET', '/items', { Range: '30-39', ...count('exact') }],
  ['exactly the cap', 'GET', '/ten'],
  ['exactly the cap, count=estimated', 'GET', '/ten', count('estimated')],
  ['exactly the cap, count=exact', 'GET', '/ten', count('exact')],
  ['empty', 'GET', '/empty'],
  ['empty, count=estimated', 'GET', '/empty', count('estimated')],
  ['empty, count=exact', 'GET', '/empty', count('exact')],
  ['stale statistics, count=estimated', 'GET', '/stale', count('estimated')],
  ['stale statistics, count=planned', 'GET', '/stale', count('planned')],
  ['stale statistics, count=exact', 'GET', '/stale', count('exact')],
  ['statistics say 5, count=planned', 'GET', '/grown', count('planned')],
  ['statistics say 5, count=estimated', 'GET', '/grown', count('estimated')],
  ['statistics say 5, filter, estimated', 'GET', '/grown?id=gt.3', count('estimated')],
  ['view, no count', 'GET', '/items_view'],
  ['view, count=estimated', 'GET', '/items_view', count('estimated')],
  ['view, count=exact', 'GET', '/items_view', count('exact')],
  ['RPC by GET', 'GET', '/rpc/list_items'],
  ['RPC by GET, count=estimated', 'GET', '/rpc/list_items', count('estimated')],
  ['RPC by GET, count=exact', 'GET', '/rpc/list_items', count('exact')],
  ['RPC by POST', 'POST', '/rpc/list_items'],
  ['RPC by POST, count=estimated', 'POST', '/rpc/list_items', count('estimated')],
  ['RPC by POST, count=exact', 'POST', '/rpc/list_items', count('exact')],
  ['RPC by POST, limit=10&offset=20', 'POST', '/rpc/list_items?limit=10&offset=20'],
  ['RPC by POST, beyond the end', 'POST', '/rpc/list_items?limit=10&offset=25'],
  ['filtered to 3 rows, count=estimated', 'GET', '/items?id=lte.3', count('estimated')],
  ['single object', 'GET', '/items?id=eq.1', { Accept: 'application/vnd.pgrst.object+json' }],
  ['HEAD, count=exact', 'HEAD', '/items', count('exact')],
  ['unknown table', 'GET', '/nope'],
]

let failed = false
for (const [name, method, path, headers = {}] of cases) {
  try {
    const init = { method, headers: { ...headers } }
    if (method === 'POST') {
      init.headers['Content-Type'] = 'application/json'
      init.body = '{}'
    }
    const response = await fetch(base + path, init)
    const text = await response.text()
    let rows = '-'
    try {
      const body = JSON.parse(text)
      rows = Array.isArray(body) ? String(body.length) : `object(${Object.keys(body).join(',')})`
    } catch {
      rows = text === '' ? 'no body' : 'not JSON'
    }
    const range = response.headers.get('content-range') ?? '(none)'
    console.log(
      `${name.padEnd(38)} | ${method.padEnd(4)} ${path.padEnd(36)} | ${String(response.status).padEnd(3)} | ${range.padEnd(9)} | ${rows}`,
    )
  } catch (error) {
    failed = true
    console.log(`${name.padEnd(38)} | ERROR ${error?.cause?.code ?? error?.message}`)
  }
}
process.exit(failed ? 1 : 0)

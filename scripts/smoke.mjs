// Installs the package into an empty folder the way a user would, then reads all
// 25 rows of the test table through both the ESM and the CommonJS build.
//
// Start the test database first: npm run env:up
// Usage: node scripts/smoke.mjs            packs and installs this checkout
//        node scripts/smoke.mjs <spec>     installs <spec> instead, e.g. supabase-all-rows@0.1.0

import { execSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const base = process.env.POSTGREST_URL ?? 'http://localhost:54399'
const run = (command, cwd) => execSync(command, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })

const work = mkdtempSync(join(tmpdir(), 'supabase-all-rows-smoke-'))
let failed = false
try {
  let spec = process.argv[2]
  // The spec goes into a shell command (npm needs a shell on Windows), so allow only package-spec characters.
  if (spec && !/^[\w@./^~<>=*-]+$/.test(spec)) throw new Error(`Not a package spec: ${spec}`)
  if (!spec) {
    run('npm run build', root)
    const [{ filename }] = JSON.parse(run(`npm pack --json --ignore-scripts --pack-destination "${work}"`, root))
    spec = join(work, filename)
  }
  writeFileSync(join(work, 'package.json'), JSON.stringify({ name: 'smoke', private: true }))
  run(`npm install --no-audit --no-fund "${spec}" @supabase/postgrest-js`, work)

  const body = `
  const client = new PostgrestClient(${JSON.stringify(base)})
  const rows = await fetchAll(() => client.from('items').select('*'), { orderBy: 'id' })
  console.log(rows.length + ' rows')
  if (rows.length !== 25) process.exit(1)
`
  writeFileSync(
    join(work, 'esm.mjs'),
    `import { fetchAll } from 'supabase-all-rows'\nimport { PostgrestClient } from '@supabase/postgrest-js'\n${body}`,
  )
  writeFileSync(
    join(work, 'cjs.cjs'),
    `const { fetchAll } = require('supabase-all-rows')\nconst { PostgrestClient } = require('@supabase/postgrest-js')\n` +
      `;(async () => {${body}})().catch((error) => {\n  console.error(error)\n  process.exit(1)\n})\n`,
  )

  for (const file of ['esm.mjs', 'cjs.cjs']) {
    try {
      process.stdout.write(`${file}: ${run(`node ${file}`, work)}`)
    } catch {
      failed = true
      console.log(`${file}: FAILED`)
    }
  }
} finally {
  rmSync(work, { recursive: true, force: true })
}
process.exit(failed ? 1 : 0)

/**
 * Publish every draft show-episode for shows that are live on the public site.
 *
 * Recommended: run against production API until a batch returns published: 0.
 *
 *   REBEL_PROD_TOKEN=<jwt> node scripts/publish-all-draft-episodes.mjs
 *
 * Optional:
 *   TARGET_API=https://rebel-backend-production.up.railway.app/api
 *   BATCH_SIZE=25000          (max episodes per API call, default 25000)
 *   MAX_TOTAL=0               (stop after this many total; 0 = no limit)
 *   --dry-run                 (count draft episodes via API only)
 *   --local                   (TARGET_API defaults to localhost)
 *   --once                    (single batch, do not loop)
 *
 * JWT: production backoffice → DevTools → Application → Local Storage → rebel_backoffice_jwt
 *
 * Local Strapi (uses database from rebel-backend .env, no HTTP timeout):
 *   npm run build
 *   node scripts/publish-all-draft-episodes.mjs --strapi
 *   node scripts/publish-all-draft-episodes.mjs --strapi --dry-run
 */
import { readFileSync, existsSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const envPath = resolve(root, '.env')
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^([^#=]+)=(.*)$/)
    if (!m) continue
    const key = m[1].trim()
    let val = m[2].trim()
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1)
    }
    if (!(key in process.env)) process.env[key] = val
  }
}

const argv = new Set(process.argv.slice(2))
const dryRun = argv.has('--dry-run')
const once = argv.has('--once')
const useStrapi = argv.has('--strapi')
const useLocal = argv.has('--local')

const TARGET_API = (
  process.env.TARGET_API ||
  (useLocal ? 'http://localhost:1337/api' : 'https://rebel-backend-production.up.railway.app/api')
).replace(/\/$/, '')
const TOKEN = String(process.env.REBEL_PROD_TOKEN || process.env.REBEL_API_TOKEN || '').trim()
const BATCH_SIZE = Math.min(
  500_000,
  Math.max(50, Number(process.env.BATCH_SIZE || 25_000) || 25_000),
)
const MAX_TOTAL = Math.max(0, Number(process.env.MAX_TOTAL || 0) || 0)

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

async function countDraftEpisodesHttp() {
  const res = await fetch(
    `${TARGET_API}/show-episodes?pagination[page]=1&pagination[pageSize]=1&status=draft`,
    {
      headers: {
        Accept: 'application/json',
        ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}),
      },
    },
  )
  if (!res.ok) {
    const text = await res.text()
    throw new Error(`Draft count failed (${res.status}): ${text.slice(0, 300)}`)
  }
  const json = await res.json()
  return json?.meta?.pagination?.total ?? 0
}

async function publishBatchHttp(maxPublish) {
  const res = await fetch(`${TARGET_API}/youtube-sources/publish-live-episodes`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: `Bearer ${TOKEN}`,
    },
    body: JSON.stringify({ maxPublish }),
  })
  const text = await res.text()
  let json
  try {
    json = text ? JSON.parse(text) : {}
  } catch {
    json = {}
  }
  if (!res.ok) {
    throw new Error(
      `Publish batch failed (${res.status}): ${json?.error?.message || text.slice(0, 400)}`,
    )
  }
  return json?.data || {}
}

async function runHttp() {
  if (!TOKEN) {
    console.error(
      'Missing REBEL_PROD_TOKEN or REBEL_API_TOKEN (backoffice JWT).',
    )
    process.exit(1)
  }

  if (dryRun) {
    const total = await countDraftEpisodesHttp()
    console.log(
      `Dry run: ${total} episode(s) listed with status=draft in the API (all shows).`,
    )
    console.log(
      'Live publish only affects draft episodes on published shows (per batch endpoint).',
    )
    return
  }

  let grandTotal = 0
  let round = 0

  while (true) {
    round += 1
    const remainingBudget =
      MAX_TOTAL > 0 ? Math.min(BATCH_SIZE, MAX_TOTAL - grandTotal) : BATCH_SIZE
    if (MAX_TOTAL > 0 && remainingBudget <= 0) {
      console.log(`Stopped: MAX_TOTAL=${MAX_TOTAL} reached.`)
      break
    }

    console.log(`Batch ${round}: publishing up to ${remainingBudget} episode(s)…`)
    const data = await publishBatchHttp(remainingBudget)
    const published = Number(data.published) || 0
    const showsTouched = Number(data.showsTouched) || 0
    const truncated = Boolean(data.truncated)
    grandTotal += published

    console.log(
      `  published ${published}, shows touched ${showsTouched}, total so far ${grandTotal}${
        truncated ? ' (batch cap hit — run again or let the script loop)' : ''
      }`,
    )

    if (published === 0) {
      console.log('Done: no more draft episodes to publish on live shows.')
      break
    }
    if (once) {
      console.log('--once: stopping after first batch.')
      break
    }
    if (MAX_TOTAL > 0 && grandTotal >= MAX_TOTAL) {
      console.log(`Stopped: MAX_TOTAL=${MAX_TOTAL} reached.`)
      break
    }

    await sleep(400)
  }
}

async function runStrapi() {
  process.chdir(root)
  process.env.NODE_ENV = process.env.NODE_ENV || 'production'

  let createStrapi
  try {
    const mod = await import('@strapi/strapi')
    createStrapi = mod.createStrapi || mod.default
  } catch (err) {
    console.error(
      'Could not load @strapi/strapi. Run npm install and npm run build from rebel-backend first.',
    )
    console.error(err instanceof Error ? err.message : err)
    process.exit(1)
  }

  const distDir = resolve(root, 'dist')
  const app =
    typeof createStrapi === 'function'
      ? createStrapi({ distDir })
      : await createStrapi()

  await app.load()
  try {
    let grandTotal = 0
    let round = 0
    while (true) {
      round += 1
      const remainingBudget =
        MAX_TOTAL > 0 ? Math.min(BATCH_SIZE, MAX_TOTAL - grandTotal) : BATCH_SIZE
      if (MAX_TOTAL > 0 && remainingBudget <= 0) break

      const sync = app.service('api::youtube-source.youtube-sync')
      const data = await sync.publishAllDraftEpisodes({
        maxPublish: remainingBudget,
        dryRun,
        requireLiveShow: true,
      })
      const published = Number(data.published) || 0
      grandTotal += published
      console.log(
        `Batch ${round}: ${dryRun ? 'would publish' : 'published'} ${published}, total ${grandTotal}${
          data.truncated ? ' (truncated)' : ''
        }`,
      )
      if (published === 0) break
      if (once) break
      if (MAX_TOTAL > 0 && grandTotal >= MAX_TOTAL) break
      await sleep(200)
    }
    console.log(dryRun ? 'Dry run complete.' : `Finished. Total published: ${grandTotal}`)
  } finally {
    await app.destroy()
  }
}

try {
  if (useStrapi) {
    await runStrapi()
  } else {
    await runHttp()
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
}
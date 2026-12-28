import { appendFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PAGE_SIZE = 100
const MAX_PAGES = 10
const PARALLEL_READS = 8
// A run created this long before the 1st can still bill this month: one crossing midnight, or one re-run since.
const LOOKBACK_DAYS = 7
// GITHUB_TOKEN gets 1,000 requests an hour per repository, and the rest of the workflow needs some of them.
const REQUESTS_KEPT = 300
const MINUTE_MS = 60_000
const DAY_MS = 24 * 60 * MINUTE_MS

export function githubGet(apiUrl, token, { timeoutMs = 20_000, retryDelayMs = 1_000 } = {}) {
  const once = async (path) => {
    const response = await fetch(`${apiUrl}${path}`, {
      headers: { Accept: 'application/vnd.github+json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) return { status: response.status, body: null }
    return { status: response.status, body: await response.json() }
  }
  // GitHub now and then answers a 5xx or drops the connection, so a read gets one more try.
  return async (path) => {
    try {
      const answer = await once(path)
      if (answer.status < 500) return answer
    } catch (error) {
      if (error.name === 'TimeoutError') throw error
    }
    await new Promise((done) => setTimeout(done, retryDelayMs))
    return once(path)
  }
}

async function read(get, path) {
  const { status, body } = await get(path)
  if (status < 200 || status >= 300) throw new Error(`GET ${path} answered ${status}`)
  return body
}

// A body without the list is a broken answer, never an empty one.
function listIn(body, key, path) {
  const list = body?.[key]
  if (!Array.isArray(list)) throw new Error(`GET ${path} answered without a ${key} list`)
  return list
}

async function readPages(get, pathOf, key) {
  const items = []
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const path = pathOf(page)
    const list = listIn(await read(get, path), key, path)
    items.push(...list)
    if (list.length < PAGE_SIZE) return items
  }
  // GitHub lists at most 1,000 results for a filtered query, so a full last page means some were left unread.
  throw new Error(`${pathOf(1)} lists more than ${MAX_PAGES * PAGE_SIZE} ${key}`)
}

// Windows minutes use up the free allowance twice as fast as Linux ones, macOS minutes ten times.
function multiplierOf(names) {
  const text = names.join(' ').toLowerCase()
  if (text.includes('macos')) return 10
  return text.includes('windows') ? 2 : 1
}

function timeOf(value) {
  const time = Date.parse(value)
  if (Number.isNaN(time)) throw new Error(`a GitHub-hosted job has no readable time: ${JSON.stringify(value)}`)
  return time
}

// Rounded up per job, as GitHub bills it; a job still running counts the minutes it has run so far.
function hostedMinutes(job, since, now) {
  if (job.runner_group_name !== 'GitHub Actions') return 0
  const started = timeOf(job.started_at)
  if (started < since) return 0
  const ended = job.completed_at ? timeOf(job.completed_at) : now.getTime()
  return Math.max(0, Math.ceil((ended - started) / MINUTE_MS)) * multiplierOf(job.labels ?? [])
}

// Asked before every batch, because workflows that start together spend the same requests. Asking is free.
async function keepRequests(get, unread) {
  const left = (await read(get, '/rate_limit'))?.resources?.core?.remaining
  if (typeof left !== 'number') throw new Error('GET /rate_limit answered without resources.core.remaining')
  if (left - unread < REQUESTS_KEPT) {
    throw new Error(`reading ${unread} more runs would leave fewer than ${REQUESTS_KEPT} of this hour's ${left} requests`)
  }
}

// Counts this repository's jobs, oldest runs first, and stops at the limit: later runs are Ubicloud's.
export async function countRepositoryMinutes(get, { repository, limit, now }) {
  const since = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)
  const from = new Date(since - LOOKBACK_DAYS * DAY_MS).toISOString().slice(0, 10)
  const runs = await readPages(
    get,
    (page) => `/repos/${repository}/actions/runs?created=${encodeURIComponent(`>=${from}`)}&per_page=${PAGE_SIZE}&page=${page}`,
    'workflow_runs'
  )
  const ids = [...new Set(runs.filter((run) => !(Date.parse(run.updated_at) < since)).map((run) => run.id))].sort(
    (a, b) => a - b
  )
  const runMinutes = async (id) => {
    const jobs = await readPages(
      get,
      (page) => `/repos/${repository}/actions/runs/${id}/jobs?filter=all&per_page=${PAGE_SIZE}&page=${page}`,
      'jobs'
    )
    // A re-run lists the jobs it kept again, with their first times, and GitHub bills those once.
    const seen = new Map(jobs.map((job) => [`${job.name}\n${job.started_at}\n${job.completed_at}`, job]))
    return [...seen.values()].reduce((sum, job) => sum + hostedMinutes(job, since, now), 0)
  }
  let total = 0
  for (let start = 0; start < ids.length && total < limit; start += PARALLEL_READS) {
    await keepRequests(get, ids.length - start)
    const minutes = await Promise.all(ids.slice(start, start + PARALLEL_READS).map(runMinutes))
    total += minutes.reduce((sum, value) => sum + value, 0)
  }
  return total
}

// What the owner has used this month across all repositories, from GitHub's own bill.
export async function billedOwnerMinutes(get, { owner, ownerType, now }) {
  const scope = ownerType === 'User' ? 'users' : 'organizations'
  const path = `/${scope}/${owner}/settings/billing/usage/summary?year=${now.getUTCFullYear()}&month=${now.getUTCMonth() + 1}&product=Actions`
  const total = listIn(await read(get, path), 'usageItems', path)
    .filter((item) => String(item.unitType).toLowerCase() === 'minutes')
    .reduce((sum, item) => sum + item.grossQuantity * multiplierOf([String(item.sku)]), 0)
  if (!Number.isFinite(total)) throw new Error(`GET ${path} answered with minutes that are not numbers`)
  return total
}

// fetch only says "fetch failed"; what went wrong is in its cause.
function reasonOf(error) {
  const cause = error.cause?.code ?? error.cause?.message
  return cause ? `${error.message} (${cause})` : error.message
}

export async function chooseRunner(env, get, usageGet, warn) {
  const { githubRunner, ubicloudRunner } = env
  const pin = env.pin.trim()
  const pinned = [githubRunner, ubicloudRunner].find((label) => label.toLowerCase() === pin.toLowerCase())
  if (pinned) return { runner: pinned, why: 'CI_RUNNER pins it.' }
  if (pin !== '') warn(`CI_RUNNER is ${JSON.stringify(pin)}, which is neither ${githubRunner} nor ${ubicloudRunner}, so it is ignored.`)

  // Number(' ') is 0, so a blank limit is caught by hand.
  const limit = String(env.limit).trim() === '' ? NaN : Number(env.limit)
  if (!Number.isFinite(limit)) {
    warn(`The limit is ${JSON.stringify(env.limit)}, which is not a number, so this run uses ${ubicloudRunner}.`)
    return { runner: ubicloudRunner, why: 'The limit is not a number.' }
  }

  let minutes
  let scope = `${env.owner} has`
  if (usageGet) {
    try {
      minutes = await billedOwnerMinutes(usageGet, env)
    } catch (error) {
      warn(`${env.owner}'s billed minutes could not be read, so only this repository is counted: ${reasonOf(error)}`)
    }
  }
  if (minutes === undefined) {
    scope = 'This repository has'
    try {
      minutes = await countRepositoryMinutes(get, { ...env, limit })
    } catch (error) {
      warn(`This month's GitHub minutes could not be counted, so this run uses ${ubicloudRunner}: ${reasonOf(error)}`)
      return { runner: ubicloudRunner, why: "This month's GitHub minutes could not be counted." }
    }
  }
  return {
    runner: minutes < limit ? githubRunner : ubicloudRunner,
    why: `${scope} used ${minutes} GitHub-hosted minutes this month; the limit is ${limit}.`,
  }
}

// GitHub reads one line per workflow command, with these characters escaped.
export function warningLine(message) {
  return `::warning::${message.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A')}`
}

function required(name) {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is not set`)
  return value
}

async function main() {
  const repository = required('GITHUB_REPOSITORY')
  const env = {
    repository,
    owner: repository.split('/')[0],
    ownerType: process.env.OWNER_TYPE,
    limit: process.env.LIMIT ?? '',
    pin: process.env.PIN ?? '',
    githubRunner: required('GITHUB_HOSTED'),
    ubicloudRunner: required('UBICLOUD'),
    now: new Date(),
  }
  const apiUrl = process.env.GITHUB_API_URL ?? 'https://api.github.com'
  const usageGet = process.env.USAGE_TOKEN ? githubGet(apiUrl, process.env.USAGE_TOKEN) : null
  const choice = await chooseRunner(env, githubGet(apiUrl, process.env.GH_TOKEN), usageGet, (message) =>
    console.log(warningLine(message))
  )
  const summary = `Runner: \`${choice.runner}\`. ${choice.why}\n`
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `runner=${choice.runner}\n`)
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary)
  console.log(summary)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main()

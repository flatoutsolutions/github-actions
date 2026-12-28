import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'

import { chooseRunner, githubGet, warningLine } from './runner.mjs'

const env = {
  repository: 'acme/app',
  owner: 'acme',
  ownerType: 'Organization',
  limit: 100,
  pin: '',
  githubRunner: 'ubuntu-latest',
  ubicloudRunner: 'ubicloud-standard-2',
  now: new Date('2026-03-15T12:00:00Z'),
}

const job = (name, minutes, more = {}) => ({
  name,
  runner_group_name: 'GitHub Actions',
  labels: ['ubuntu-latest'],
  started_at: '2026-03-02T10:00:00Z',
  completed_at: new Date(Date.parse('2026-03-02T10:00:00Z') + minutes * 60_000).toISOString(),
  ...more,
})

// `remaining` is what each /rate_limit read answers in turn; the last one repeats.
function api(jobs, { remaining = [1000], runs = 1 } = {}) {
  const left = [...remaining]
  const allRuns = Array.from({ length: runs }, (_, index) => ({ id: index + 1, updated_at: '2026-03-02T11:00:00Z' }))
  return async (path) => {
    if (path === '/rate_limit') {
      return { status: 200, body: { resources: { core: { remaining: left.length > 1 ? left.shift() : left[0] } } } }
    }
    const page = Number(new URLSearchParams(path.split('?')[1]).get('page'))
    const pageOf = (list) => list.slice((page - 1) * 100, page * 100)
    if (path.includes('/jobs?')) return { status: 200, body: { jobs: pageOf(jobs) } }
    return { status: 200, body: { workflow_runs: pageOf(allRuns) } }
  }
}

const choose = async (get, more = {}, usageGet = null) => {
  const warnings = []
  const choice = await chooseRunner({ ...env, ...more }, get, usageGet, (warning) => warnings.push(warning))
  return { ...choice, warnings }
}

test('stays on GitHub under the limit and switches at it', async () => {
  assert.equal((await choose(api([job('a', 99)]))).runner, 'ubuntu-latest')
  assert.equal((await choose(api([job('a', 100)]))).runner, 'ubicloud-standard-2')
})

test('counts a kept job once, and leaves out other runners and last month', async () => {
  const jobs = [
    job('a', 60),
    job('a', 60),
    job('b', 500, { runner_group_name: 'ubicloud' }),
    job('c', 500, { started_at: '2026-02-27T10:00:00Z', completed_at: '2026-02-27T20:00:00Z' }),
  ]
  assert.match((await choose(api(jobs))).why, /used 60 /)
})

test('counts macOS ten times and Windows twice', async () => {
  const jobs = [job('m', 3, { labels: ['macos-latest'] }), job('w', 4, { labels: ['windows-latest'] })]
  assert.match((await choose(api(jobs))).why, /used 38 /)
})

test('a pin skips the count, and an unknown pin is ignored', async () => {
  const broken = async () => assert.fail('nothing should be read')
  assert.equal((await choose(broken, { pin: 'UBUNTU-LATEST' })).runner, 'ubuntu-latest')
  const ignored = await choose(api([]), { pin: 'mine' })
  assert.equal(ignored.runner, 'ubuntu-latest')
  assert.equal(ignored.warnings.length, 1)
})

test('a pin matches whatever its case or spaces, and gives the label as configured', async () => {
  const broken = async () => assert.fail('nothing should be read')
  assert.equal((await choose(broken, { pin: 'ubuntu-latest ' })).runner, 'ubuntu-latest')
  const mixed = await choose(broken, { pin: 'ubicloud-standard-4', ubicloudRunner: 'Ubicloud-Standard-4' })
  assert.equal(mixed.runner, 'Ubicloud-Standard-4')
})

test('an unreadable limit means Ubicloud, unless a pin decides first', async () => {
  for (const limit of ['1,700', ' ']) {
    const choice = await choose(api([]), { limit })
    assert.equal(choice.runner, 'ubicloud-standard-2')
    assert.equal(choice.warnings.length, 1)
    assert.match(choice.warnings[0], /not a number/)
    const pinned = await choose(api([]), { limit, pin: 'ubuntu-latest' })
    assert.equal(pinned.runner, 'ubuntu-latest')
    assert.equal(pinned.warnings.length, 0)
  }
  assert.equal((await choose(api([job('a', 99)]), { limit: '100' })).runner, 'ubuntu-latest')
})

test('rounds each job up, and counts a running job up to now', async () => {
  assert.match((await choose(api([job('a', 61 / 60)]))).why, /used 2 /)
  const running = job('b', 0, { started_at: '2026-03-15T11:30:00Z', completed_at: null })
  assert.match((await choose(api([running]))).why, /used 30 /)
})

test('counts every page of runs, and gives up when there are more than it can list', async () => {
  assert.match((await choose(api([job('a', 1)], { runs: 101 }), { limit: 200 })).why, /used 101 /)
  const tooMany = await choose(api([], { runs: 1000, remaining: [5000] }))
  assert.equal(tooMany.runner, 'ubicloud-standard-2')
  assert.equal(tooMany.warnings.length, 1)
})

test('goes to Ubicloud when the count fails or would use up the requests', async () => {
  const gets = [
    async () => ({ status: 403, body: null }),
    async () => ({ status: 200, body: {} }),
    api([], { remaining: [300] }),
    // Other workflows spend the same requests while this one counts.
    api([], { remaining: [1000, 300], runs: 9 }),
  ]
  for (const get of gets) {
    const choice = await choose(get)
    assert.equal(choice.runner, 'ubicloud-standard-2')
    assert.equal(choice.warnings.length, 1)
  }
})

test("a usage token counts the whole owner from GitHub's bill", async () => {
  const items = [
    { sku: 'actions_linux', unitType: 'minutes', grossQuantity: 50 },
    { sku: 'actions_macos', unitType: 'minutes', grossQuantity: 5 },
    { sku: 'actions_storage', unitType: 'GigabyteHours', grossQuantity: 900 },
  ]
  const paths = []
  const usage = async (path) => (paths.push(path), { status: 200, body: { usageItems: items } })
  const choice = await choose(api([]), {}, usage)
  assert.equal(choice.runner, 'ubicloud-standard-2')
  assert.match(choice.why, /acme has used 100 /)
  assert.match(paths[0], /^\/organizations\/acme\/.*year=2026&month=3/)
  await choose(api([]), { ownerType: 'User' }, usage)
  assert.match(paths[1], /^\/users\/acme\//)
})

test('a refused usage token falls back to this repository', async () => {
  const choice = await choose(api([job('a', 5)]), {}, async () => ({ status: 403, body: null }))
  assert.equal(choice.runner, 'ubuntu-latest')
  assert.match(choice.why, /This repository has used 5 /)
  assert.equal(choice.warnings.length, 1)
})

test('a bill without quantities falls back to this repository', async () => {
  const usage = async () => ({ status: 200, body: { usageItems: [{ sku: 'actions_linux', unitType: 'minutes' }] } })
  const choice = await choose(api([job('a', 5)]), {}, usage)
  assert.equal(choice.runner, 'ubuntu-latest')
  assert.match(choice.why, /This repository has used 5 /)
  assert.equal(choice.warnings.length, 1)
})

test('a warning names the network cause and stays on one line', async () => {
  const refused = async () => {
    throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } })
  }
  const { warnings } = await choose(refused, {}, refused)
  assert.equal(warnings.length, 2)
  for (const warning of warnings) assert.match(warning, /fetch failed \(ECONNREFUSED\)$/)
  assert.equal(warningLine('5%\r\nb'), '::warning::5%25%0D%0Ab')
})

test('a read is tried again once after a 5xx, and not after a 403', async (t) => {
  const seen = []
  const server = createServer((request, response) => {
    seen.push(request.url)
    response.writeHead(Number(request.url.slice(1))).end()
  })
  await new Promise((ready) => server.listen(0, '127.0.0.1', ready))
  t.after(() => server.close())
  const get = githubGet(`http://127.0.0.1:${server.address().port}`, '', { retryDelayMs: 1 })
  assert.equal((await get('/500')).status, 500)
  assert.equal((await get('/403')).status, 403)
  assert.deepEqual(seen, ['/500', '/500', '/403'])
})

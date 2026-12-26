import assert from 'node:assert/strict'
import { test } from 'node:test'

import { chooseRunner } from './runner.mjs'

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

function api(jobs, { remaining = 1000 } = {}) {
  return async (path) => {
    if (path === '/rate_limit') return { status: 200, body: { resources: { core: { remaining } } } }
    if (path.includes('/jobs?')) return { status: 200, body: { jobs } }
    return { status: 200, body: { workflow_runs: [{ id: 1, updated_at: '2026-03-02T11:00:00Z' }] } }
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

test('goes to Ubicloud when the count fails or would use up the requests', async () => {
  for (const get of [async () => ({ status: 403, body: null }), api([], { remaining: 300 })]) {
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

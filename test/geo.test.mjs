/**
 * IP geolocation: which addresses are worth asking about, which provider
 * answers, how answers and failures are cached, and that the snapshot carries
 * the country onto each node.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

import { Collector } from '../lib/collector.js'
import {
  GEO_FAIL_TTL_MS,
  GEO_OK_TTL_MS,
  GeoResolver,
  isPublicIp,
} from '../lib/geo.js'
import { openStore } from '../lib/store.js'

/** Temp roots created by this file. */
const roots = []

/** Make a fresh temp directory that is cleaned up at the end. */
function tempRoot() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-sm-geo-'))
  roots.push(dir)
  return dir
}

after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true })
})

/** A Map-backed store exposing only the two geo cache methods. */
function fakeStore() {
  const rows = new Map()
  return {
    rows,
    getGeo: (host) => {
      const row = rows.get(host)
      return row === undefined ? null : { ...row }
    },
    upsertGeo: (row) => { rows.set(row.host, { ...row }) },
  }
}

/** A fetch answer with a JSON body. */
function jsonResponse(body, ok = true) {
  return { ok, text: async () => JSON.stringify(body) }
}

test('only globally routable literals count as public', () => {
  for (const ip of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '172.32.0.1', '100.128.0.1', '2606:4700:4700::1111', '2001:4860:4860::8888', '::ffff:8.8.8.8']) {
    assert.equal(isPublicIp(ip), true, `${ip} is public`)
  }
  for (const ip of [
    '10.0.0.9', '172.16.0.1', '172.31.255.255', '192.168.1.1', '127.0.0.1', '169.254.1.1',
    '100.64.0.1', '100.127.255.254', '0.1.2.3', '224.0.0.1', '255.255.255.255',
    '192.0.2.1', '198.51.100.7', '203.0.113.9', '198.18.0.1', '192.0.0.1',
    '::', '::1', 'fd00::1', 'fc00::1', 'fe80::1', 'fe80::1%eth0', 'ff02::1', '2001:db8::1',
    '::ffff:10.0.0.1', '::ffff:192.168.0.1',
  ]) {
    assert.equal(isPublicIp(ip), false, `${ip} is not public`)
  }
  for (const bad of ['', 'not-an-ip', '999.1.1.1', '1.2.3', null, undefined, 42]) {
    assert.equal(isPublicIp(bad), false, `${String(bad)} is not an address`)
  }
})

test('a fresh answer is served from the cache until its 30-day TTL ends', async () => {
  const store = fakeStore()
  let now = 1_000_000
  let fetches = 0
  const resolver = new GeoResolver({
    store,
    now: () => now,
    fetch: async () => {
      fetches += 1
      return jsonResponse({ success: true, country_code: 'us' })
    },
  })

  await resolver.refresh(['8.8.8.8', ' 8.8.8.8 ', '', null])
  assert.equal(fetches, 1, 'the list is deduplicated and one lookup is made')
  assert.equal(resolver.countryFor('8.8.8.8'), 'US')
  assert.deepEqual(store.getGeo('8.8.8.8'), { host: '8.8.8.8', ip: '8.8.8.8', country: 'US', checkedAt: 1_000_000 })

  now += GEO_OK_TTL_MS - 1
  await resolver.refresh(['8.8.8.8'])
  assert.equal(fetches, 1, 'nothing is asked while the answer is fresh')

  now += 1
  await resolver.refresh(['8.8.8.8'])
  assert.equal(fetches, 2, 'an expired answer is refreshed')
})

test('a failed lookup is retried after six hours, not on every sweep', async () => {
  const store = fakeStore()
  let now = 5_000_000
  let fetches = 0
  const resolver = new GeoResolver({
    store,
    now: () => now,
    fetch: async () => {
      fetches += 1
      return jsonResponse({ success: false })
    },
  })

  await resolver.refresh(['8.8.4.4'])
  assert.equal(fetches, 4, 'every provider is tried once before giving up')
  assert.deepEqual(store.getGeo('8.8.4.4'), { host: '8.8.4.4', ip: '8.8.4.4', country: null, checkedAt: 5_000_000 })
  assert.equal(resolver.countryFor('8.8.4.4'), null)

  await resolver.refresh(['8.8.4.4'])
  assert.equal(fetches, 4, 'the failure is fresh for six hours')
  now += GEO_FAIL_TTL_MS - 1
  await resolver.refresh(['8.8.4.4'])
  assert.equal(fetches, 4)
  now += 1
  await resolver.refresh(['8.8.4.4'])
  assert.equal(fetches, 8, 'after six hours the lookup is retried')
})

test('providers are tried in order and the first valid code wins', async () => {
  const store = fakeStore()
  const calls = []
  const answers = [
    jsonResponse({ success: false }),
    jsonResponse({}, false),
    jsonResponse({ status: 'success', countryCode: 'sg' }),
    jsonResponse({ country_code: 'JP' }),
  ]
  const resolver = new GeoResolver({
    store,
    now: () => 7_000,
    lookup: async () => '8.8.4.4',
    fetch: async (url) => {
      calls.push(url)
      return answers.shift()
    },
  })

  await resolver.refresh(['sg.example'])
  assert.equal(calls.length, 3, 'stops at the first provider with a valid answer')
  assert.match(calls[0], /^https:\/\/ipwho\.is\/8\.8\.4\.4\?fields=success,country_code$/)
  assert.match(calls[1], /^https:\/\/api\.ip\.sb\/geoip\/8\.8\.4\.4$/)
  assert.match(calls[2], /^http:\/\/ip-api\.com\/json\/8\.8\.4\.4\?fields=status,countryCode$/)
  assert.deepEqual(store.getGeo('sg.example'), { host: 'sg.example', ip: '8.8.4.4', country: 'SG', checkedAt: 7_000 })
  assert.equal(resolver.countryFor('sg.example'), 'SG')
})

test('a provider that throws or times out falls through to the next one', async () => {
  const store = fakeStore()
  let calls = 0
  const resolver = new GeoResolver({
    store,
    fetch: async () => {
      calls += 1
      if (calls === 1) throw new Error('socket hang up')
      if (calls === 2) return { ok: true, text: async () => { throw new Error('body aborted') } }
      return { ok: true, text: async () => 'de\n' }
    },
  })
  await resolver.refresh(['1.1.1.1'])
  assert.equal(calls, 4, 'all four providers were reached')
  assert.equal(resolver.countryFor('1.1.1.1'), 'DE', 'the plain-text provider answered')
})

test('private literals are never sent anywhere and never cached', async () => {
  const store = fakeStore()
  let fetches = 0
  const resolver = new GeoResolver({ store, fetch: async () => { fetches += 1; return jsonResponse({ country_code: 'US' }) } })
  await resolver.refresh(['10.0.0.9', '192.168.1.5', '127.0.0.1', '100.64.0.1', '::1', 'fe80::1', '::ffff:10.1.2.3'])
  assert.equal(fetches, 0)
  assert.equal(store.rows.size, 0)
  assert.equal(resolver.countryFor('10.0.0.9'), null)
})

test('a hostname is resolved first; private or unresolvable targets cache as failures', async () => {
  const store = fakeStore()
  let fetches = 0
  let lookups = 0
  const resolver = new GeoResolver({
    store,
    now: () => 9_000,
    fetch: async () => { fetches += 1; return jsonResponse({ success: true, country_code: 'JP' }) },
    lookup: async (host) => {
      lookups += 1
      if (host === 'nas.lan') return { address: '192.168.1.9' }
      if (host === 'nx.invalid') throw new Error('ENOTFOUND')
      if (host === 'weird.example') return 'not-an-ip'
      return '45.33.32.156'
    },
  })

  await resolver.refresh(['nas.lan', 'nx.invalid', 'weird.example', 'vps.example'])
  assert.equal(lookups, 4)
  assert.equal(fetches, 1, 'only the public hostname reaches a provider')
  assert.deepEqual(store.getGeo('nas.lan'), { host: 'nas.lan', ip: '192.168.1.9', country: null, checkedAt: 9_000 })
  assert.deepEqual(store.getGeo('nx.invalid'), { host: 'nx.invalid', ip: null, country: null, checkedAt: 9_000 })
  assert.deepEqual(store.getGeo('weird.example'), { host: 'weird.example', ip: null, country: null, checkedAt: 9_000 })
  assert.deepEqual(store.getGeo('vps.example'), { host: 'vps.example', ip: '45.33.32.156', country: 'JP', checkedAt: 9_000 })

  await resolver.refresh(['nas.lan', 'nx.invalid'])
  assert.equal(lookups, 4, 'DNS is not asked again while the failure is fresh')
})

test('two concurrent sweeps share one in-flight lookup per host', async () => {
  const store = fakeStore()
  let release
  const gate = new Promise((resolve) => { release = resolve })
  let fetches = 0
  const resolver = new GeoResolver({
    store,
    fetch: async () => {
      fetches += 1
      await gate
      return jsonResponse({ success: true, country_code: 'DE' })
    },
  })
  const first = resolver.ensure('45.33.32.156')
  const second = resolver.ensure('45.33.32.156')
  assert.equal(first, second, 'the same promise is handed out twice')
  release()
  assert.deepEqual(await Promise.all([first, second]), ['DE', 'DE'])
  assert.equal(fetches, 1)

  const third = await resolver.ensure('45.33.32.156')
  assert.equal(third, 'DE')
  assert.equal(fetches, 1, 'the cached answer needs no second lookup')
})

test('without a store the resolver stays idle and asks no provider', async () => {
  let fetches = 0
  const idle = new GeoResolver({
    fetch: async () => { fetches += 1; return jsonResponse({ success: true, country_code: 'US' }) },
  })
  assert.equal(idle.countryFor('8.8.8.8'), null)
  await assert.doesNotReject(idle.refresh(['8.8.8.8']))
  assert.equal(fetches, 0, 'no cache means no lookup at all')

  // A fetch that is not callable (a stripped global, a bad injection) is treated the same way.
  const store = fakeStore()
  const broken = new GeoResolver({ store, fetch: 'not-a-function' })
  await assert.doesNotReject(broken.refresh(['8.8.8.8']))
  assert.equal(store.rows.size, 0)
})

test('the snapshot exposes the cached country per node, unset when unknown', async () => {
  const store = await openStore({ dshHome: tempRoot(), keep: 100 })
  const config = {
    intervalMs: 30_000, concurrency: 6, execTimeoutMs: 12_000, connectTimeoutMs: 15_000,
    dshHome: '', sshDir: '', agentSocket: '', includeTag: '', excludeAliases: [],
    cpuAlertPct: 85, memAlertPct: 90, diskAlertPct: 90, keep: 2880, announceToAgent: false, hosts: [],
  }
  const now = Date.now()
  const collector = new Collector({ getConfig: () => config, store, geo: new GeoResolver({ store }) })
  try {
    store.upsertGeo({ host: '203.0.113.50', ip: '203.0.113.50', country: 'sg', checkedAt: now })
    store.upsertGeo({ host: '192.0.2.60', ip: '192.0.2.60', country: null, checkedAt: now })
    const node = (alias, host) => ({
      alias, host, port: 22, user: 'root', source: 'panel', status: 'online', lastOk: now,
      lastError: null, latencyMs: 20, osName: 'Debian 12', kernel: '6.1.0', arch: 'x86_64',
      cores: 4, cpuModel: 'Xeon',
    })
    store.upsertNode(node('sg-01', '203.0.113.50'))
    store.upsertNode(node('unk-01', '192.0.2.60'))

    const nodes = collector.snapshot().nodes
    const byAlias = new Map(nodes.map((node) => [node.alias, node]))
    assert.equal(byAlias.get('sg-01').country, 'SG', 'an auto-detected country reaches the node row')
    assert.equal(byAlias.get('unk-01').country, null, 'a host without an answer stays unset')
  } finally {
    collector.dispose()
    store.close()
  }
})

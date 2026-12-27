/**
 * Geolocate each monitored host by its address, so the servers table can show a
 * flag and a region without anyone typing a country by hand.
 *
 * Three rules shape this module:
 *
 * - It is decoration. The sweep must never wait on the internet: lookups run
 *   alongside the SSH round-trips and every failure collapses to "no country".
 * - Private and loopback addresses are never looked up. Asking a public API
 *   about `10.0.0.9` only leaks that the panel exists; it cannot answer anyway.
 * - Answers are cached in the store (`geo_cache`, keyed by the host string the
 *   operator configured — an IP or a hostname). Successes last 30 days,
 *   failures six hours, so a flaky provider is not hammered every sweep.
 *
 * Only one provider is asked at a time; the list is tried in order until one
 * returns a valid ISO 3166-1 alpha-2 code.
 *
 * @module dsh-fleet-monitor/geo
 */

import { isIP } from 'node:net'
import { lookup as dnsLookup } from 'node:dns/promises'
import { normalizeCountry } from './countries.js'

/** A resolved country is good for a month. */
export const GEO_OK_TTL_MS = 30 * 24 * 60 * 60 * 1000

/** A failed lookup (or a private target) is retried after six hours. */
export const GEO_FAIL_TTL_MS = 6 * 60 * 60 * 1000

/** Per-provider budget; four providers give a worst case of about ten seconds. */
export const GEO_PROVIDER_TIMEOUT_MS = 2500

/** Sent so the providers can identify the caller; none of them requires a key. */
const USER_AGENT = 'dsh-fleet-monitor (+https://github.com/xianfeng1012/dsh-fleet-monitor)'

/**
 * JSON body helper for provider pickers: malformed JSON is just a failed try.
 * @param text - response body.
 * @returns parsed value, or null.
 */
function parseJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/**
 * Free, key-less geolocation endpoints, tried in this order.
 *
 * Each `pick` receives the response text and returns a raw region code (or
 * something falsy); `normalizeCountry` decides whether it is usable. Only the
 * first provider that answers with a valid code is used for a given address.
 */
export const GEO_PROVIDERS = Object.freeze([
  Object.freeze({
    name: 'ipwho.is',
    url: (ip) => `https://ipwho.is/${ip}?fields=success,country_code`,
    pick: (text) => {
      const data = parseJson(text)
      return data?.success === true ? data.country_code : null
    },
  }),
  Object.freeze({
    name: 'api.ip.sb',
    url: (ip) => `https://api.ip.sb/geoip/${ip}`,
    pick: (text) => parseJson(text)?.country_code ?? null,
  }),
  Object.freeze({
    name: 'ip-api.com',
    url: (ip) => `http://ip-api.com/json/${ip}?fields=status,countryCode`,
    pick: (text) => {
      const data = parseJson(text)
      return data?.status === 'success' ? data.countryCode : null
    },
  }),
  Object.freeze({
    name: 'ipapi.co',
    url: (ip) => `https://ipapi.co/${ip}/country/`,
    pick: (text) => text,
  }),
])

/**
 * Whether an IPv4 dotted quad is a globally routable address.
 * @param ip - IPv4 literal.
 */
function isPublicIPv4(ip) {
  const parts = ip.split('.')
  if (parts.length !== 4) return false
  const octets = parts.map((part) => Number(part))
  if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return false
  const [a, b, c] = octets
  if (a === 0 || a === 10 || a === 127) return false
  if (a === 100 && b >= 64 && b <= 127) return false // carrier-grade NAT (RFC 6598)
  if (a === 169 && b === 254) return false // link-local
  if (a === 172 && b >= 16 && b <= 31) return false // private
  if (a === 192 && b === 168) return false // private
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false // IETF protocol / TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return false // benchmarking
  if (a === 198 && b === 51 && c === 100) return false // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return false // TEST-NET-3
  if (a >= 224) return false // multicast, reserved, broadcast
  return true
}

/**
 * Whether a literal IP address is globally routable and therefore worth a
 * geolocation lookup. IPv4-mapped IPv6 addresses (`::ffff:a.b.c.d`) are
 * judged as the IPv4 address they carry.
 * @param input - IPv4 or IPv6 literal.
 * @returns true only for a public unicast address.
 */
export function isPublicIp(input) {
  if (typeof input !== 'string') return false
  let ip = input.trim().toLowerCase()
  // Drop a scope suffix (`fe80::1%eth0`) so the prefix checks see the address.
  const zone = ip.indexOf('%')
  if (zone !== -1) ip = ip.slice(0, zone)
  const version = isIP(ip)
  if (version === 4) return isPublicIPv4(ip)
  if (version !== 6) return false
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(ip)
  if (mapped !== null) return isPublicIPv4(mapped[1])
  if (ip === '::' || ip === '::1') return false
  if (/^f[cd]/.test(ip)) return false // unique local fc00::/7
  if (/^fe[89ab]/.test(ip)) return false // link-local fe80::/10
  if (/^ff/.test(ip)) return false // multicast
  if (/^2001:db8(?::|$)/.test(ip)) return false // documentation
  return true
}

/**
 * Resolves host strings to country codes, with the store as its cache.
 *
 * The store needs `getGeo(host)` and `upsertGeo(row)`; both bundled backends
 * provide them. Without a store the resolver stays idle: there would be no
 * cache to consult, and `refresh` would only add latency to the sweep.
 */
export class GeoResolver {
  /**
   * @param options - resolver inputs.
   * @param options.store - history store used as the `geo_cache`.
   * @param options.fetch - fetch implementation; defaults to the global.
   * @param options.lookup - `(hostname) => Promise<{address}|string>`; defaults to `dns.promises.lookup`.
   * @param options.now - clock; defaults to `Date.now`.
   * @param options.providers - provider list; defaults to {@link GEO_PROVIDERS}.
   */
  constructor(options = {}) {
    this.store = options.store ?? null
    this.fetch = options.fetch ?? globalThis.fetch
    this.lookup = options.lookup ?? ((hostname) => dnsLookup(hostname))
    this.now = options.now ?? (() => Date.now())
    this.providers = options.providers ?? GEO_PROVIDERS
    this.okTtlMs = options.okTtlMs ?? GEO_OK_TTL_MS
    this.failTtlMs = options.failTtlMs ?? GEO_FAIL_TTL_MS
    this.providerTimeoutMs = options.providerTimeoutMs ?? GEO_PROVIDER_TIMEOUT_MS
    /** Lookups already in flight, keyed by host, so two sweeps never duplicate one. */
    this.inflight = new Map()
  }

  /**
   * The cached country code for a host string, without any network access.
   * @param host - the `host` field of a node row (IP literal or hostname).
   * @returns two-letter code, or null when unknown.
   */
  countryFor(host) {
    if (this.store === null || typeof host !== 'string' || host === '') return null
    try {
      const row = this.store.getGeo(host)
      return normalizeCountry(row?.country)
    } catch {
      return null
    }
  }

  /**
   * Make sure every host in the list has a fresh cache row, then return.
   *
   * Calls are safe to overlap; each host has at most one lookup in flight and
   * the rest await it. Rejections are absorbed per host, so one bad hostname
   * cannot fail the batch. Resolves to nothing: callers read `countryFor`, or
   * the snapshot the collector builds afterwards.
   * @param hosts - host strings from the discovered host list.
   */
  async refresh(hosts) {
    if (this.store === null || typeof this.fetch !== 'function') return
    const unique = []
    const seen = new Set()
    for (const host of Array.isArray(hosts) ? hosts : []) {
      if (typeof host !== 'string') continue
      const trimmed = host.trim()
      if (trimmed === '' || seen.has(trimmed)) continue
      seen.add(trimmed)
      unique.push(trimmed)
    }
    await Promise.all(unique.map((host) => this.ensure(host).catch(() => null)))
  }

  /**
   * Whether a cached row is still authoritative for this host.
   * @param row - cached row from the store.
   */
  isFresh(row) {
    if (row === null || row === undefined) return false
    const checkedAt = typeof row.checkedAt === 'number' && Number.isFinite(row.checkedAt) ? row.checkedAt : 0
    const ttl = normalizeCountry(row.country) === null ? this.failTtlMs : this.okTtlMs
    return this.now() - checkedAt < ttl
  }

  /**
   * Resolve one host (cache first, single-flight) and return its country.
   * @param host - host string.
   * @returns two-letter code or null; never rejects for lookup failures.
   */
  ensure(host) {
    const cached = this.store.getGeo(host)
    if (this.isFresh(cached)) return Promise.resolve(this.countryFor(host))
    const pending = this.inflight.get(host)
    if (pending !== undefined) return pending
    const promise = this.resolve(host)
      .catch(() => null)
      .finally(() => { this.inflight.delete(host) })
    this.inflight.set(host, promise)
    return promise
  }

  /**
   * Turn a host into an IP (DNS if needed), then into a country, and write the
   * answer to the cache. Private literals are answered without a cache write or
   * any network traffic; hostnames that resolve privately are cached as a
   * failure for the short TTL.
   * @param host - host string.
   * @returns two-letter code or null.
   */
  async resolve(host) {
    let ip = isIP(host) === 0 ? null : host
    if (ip === null) {
      try {
        const answer = await this.lookup(host)
        ip = typeof answer === 'string' ? answer : (answer?.address ?? null)
      } catch {
        ip = null
      }
      if (typeof ip !== 'string' || isIP(ip) === 0) {
        this.store.upsertGeo({ host, ip: null, country: null, checkedAt: this.now() })
        return null
      }
      if (!isPublicIp(ip)) {
        this.store.upsertGeo({ host, ip, country: null, checkedAt: this.now() })
        return null
      }
    } else if (!isPublicIp(ip)) {
      // A literal private/loopback IP: nothing to ask anyone, nothing to cache.
      return null
    }
    const country = await this.probe(ip)
    this.store.upsertGeo({ host, ip, country, checkedAt: this.now() })
    return country
  }

  /**
   * Ask each provider in turn until one returns a valid country code.
   * @param ip - a public IP literal.
   * @returns two-letter code or null when every provider failed.
   */
  async probe(ip) {
    for (const provider of this.providers) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), this.providerTimeoutMs)
      timer.unref?.()
      try {
        const response = await this.fetch(provider.url(ip), {
          signal: controller.signal,
          headers: { accept: 'application/json, text/plain;q=0.9, */*;q=0.1', 'user-agent': USER_AGENT },
        })
        if (response === null || response === undefined || response.ok !== true) continue
        const text = await response.text()
        const country = normalizeCountry(provider.pick(text))
        if (country !== null) return country
      } catch {
        // Timeout, DNS failure, malformed body: move on to the next provider.
      } finally {
        clearTimeout(timer)
      }
    }
    return null
  }
}

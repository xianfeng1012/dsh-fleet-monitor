/**
 * Sorting the servers table: the state machine, the comparator, the header wiring,
 * the manual (drag) order, the country badge and the selection helpers.
 *
 * The bundle has no test renderer, so this file does what `client.test.mjs` does
 * for the page: load the script the way the host does, then call the exported test
 * seam. Text assertions alone cannot tell a working toggle from a header that
 * renders an arrow and sorts nothing, and "the arrow is there but nothing moves"
 * is exactly the failure this feature could ship with.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { ISO_COUNTRY_CODES as SERVER_CODES, normalizeCountry } from '../lib/countries.js'

const SOURCE = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

/** A React stand-in: the bundle only reads these off the object at load time. */
const REACT_STUB = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  Fragment: Symbol('Fragment'),
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect: () => {},
  useMemo: (factory) => factory(),
  useCallback: (fn) => fn,
  useRef: (initial) => ({ current: initial }),
}

/** Captures what the bundle registers with `window.__ModuleLoader__`. */
const registrations = []

globalThis.window = {
  __ModuleLoader__: {
    load(entry) {
      registrations.push(entry)
    },
  },
  location: { hash: '' },
  addEventListener: () => {},
  removeEventListener: () => {},
}

await import('../lib/client.js')

const entry = registrations[0]

const TESTING = entry.factory((name) => {
  if (name === 'react') return REACT_STUB
  throw new Error(`the client bundle required an unexpected module: ${name}`)
}).__testing

const {
  HOST_COLUMNS,
  SORTABLE_COLUMNS,
  SORT_SPEC,
  ORDER_STORAGE_KEY,
  LEGACY_ORDER_STORAGE_KEY,
  MANUAL_KEY,
  DEFAULT_ORDER,
  normalizeOrder,
  SortHeader,
  nextOrder,
  sortNodes,
  readStoredOrder,
  storeOrder,
  moveItem,
  ISO_COUNTRY_CODES,
  COUNTRY_OPTIONS,
  flagEmoji,
  countryName,
  countryBadge,
} = TESTING

/**
 * One host entry, shaped like the snapshot's nodes.
 * @param overrides - fields to replace.
 */
function host(overrides) {
  return {
    alias: 'h',
    host: '192.0.2.1',
    port: 22,
    source: 'panel',
    status: 'online',
    cpuPct: 10,
    mem: { pct: 20 },
    disk: { pct: 30 },
    net: { rxBps: 100, txBps: 50 },
    load: [0.5, 0.4, 0.3],
    latencyMs: 20,
    uptimeSec: 3600,
    alerts: [],
    ...overrides,
  }
}

/** The aliases of a sorted list, in order. */
function aliases(list) {
  return list.map((node) => node.alias)
}

/**
 * Flatten an element tree built by the React stub, invoking function components
 * the way React would.
 */
function walkTree(node, out = []) {
  if (node === null || node === undefined) return out
  if (Array.isArray(node)) {
    for (const item of node) walkTree(item, out)
    return out
  }
  if (typeof node === 'object' && node.type !== undefined) {
    if (typeof node.type === 'function') return walkTree(node.type(node.props), out)
    out.push(node)
    for (const child of node.children ?? []) walkTree(child, out)
  }
  return out
}

/** Run a block with a stubbed localStorage, restoring the previous one after. */
function withStorage(storage, run) {
  const original = globalThis.localStorage
  globalThis.localStorage = storage
  try {
    run()
  } finally {
    if (original === undefined) delete globalThis.localStorage
    else globalThis.localStorage = original
  }
}

/** A Map-backed localStorage stand-in. */
function memoryStorage() {
  const stored = new Map()
  return {
    stored,
    getItem: (key) => (stored.has(key) ? stored.get(key) : null),
    setItem: (key, value) => { stored.set(key, String(value)) },
  }
}

// ── columns and comparator ─────────────────────────────────────────────────

test('the comparator covers exactly the sortable columns', () => {
  assert.equal(HOST_COLUMNS[0], 'select', 'the checkbox and drag grip open the row')
  assert.deepEqual(
    SORTABLE_COLUMNS,
    HOST_COLUMNS.filter((column) => column !== 'actions' && column !== 'select'),
    'the toolbar and the header offer the same columns',
  )
  assert.deepEqual(
    Object.keys(SORT_SPEC).sort(),
    [...SORTABLE_COLUMNS].sort(),
    'every offered column has a reader and no column is read twice',
  )
  assert.ok(!SORTABLE_COLUMNS.includes('actions'), 'the actions column has nothing to sort by')
  assert.ok(!SORTABLE_COLUMNS.includes('select'), 'the checkbox column has nothing to sort by')
  assert.ok(!SORTABLE_COLUMNS.includes(MANUAL_KEY), 'manual is an order, not a column')
  assert.equal(MANUAL_KEY, 'manual')
})

test('status sorts online first, and the second click puts offline on top', () => {
  const nodes = [
    host({ alias: 'c', status: 'offline' }),
    host({ alias: 'a', status: 'online' }),
    host({ alias: 'b', status: 'skipped' }),
  ]
  assert.deepEqual(aliases(sortNodes(nodes, { key: 'status', dir: 'asc' })), ['a', 'b', 'c'])
  assert.deepEqual(aliases(sortNodes(nodes, { key: 'status', dir: 'desc' })), ['c', 'b', 'a'])
})

test('a status the panel does not know never outranks a real one', () => {
  // `status.unknown` is in the dictionary, so a future collector could emit it.
  // Descending has to put the hosts that need attention on top, not a stranger.
  const nodes = [
    host({ alias: 'z', status: 'unknown' }),
    host({ alias: 'b', status: 'offline' }),
    host({ alias: 'c', status: 'online' }),
  ]
  const descending = sortNodes(nodes, { key: 'status', dir: 'desc' })
  assert.equal(descending[0].status, 'offline', 'offline is first when descending')
  assert.equal(descending[descending.length - 1].status, 'online', 'online is last when descending')
  assert.equal(sortNodes(nodes, { key: 'status', dir: 'asc' })[0].status, 'online')
})

test('a host with no reading sinks, whichever direction is applied', () => {
  const nodes = [
    host({ alias: 'a', cpuPct: 5 }),
    host({ alias: 'b', cpuPct: null }),
    host({ alias: 'c', cpuPct: 90 }),
    host({ alias: 'd', cpuPct: Number.NaN }),
    host({ alias: 'e', cpuPct: undefined }),
  ]
  assert.deepEqual(
    aliases(sortNodes(nodes, { key: 'cpu', dir: 'desc' })),
    ['c', 'a', 'b', 'd', 'e'],
    'busiest first, unknown last',
  )
  assert.deepEqual(
    aliases(sortNodes(nodes, { key: 'cpu', dir: 'asc' })),
    ['a', 'c', 'b', 'd', 'e'],
    'quietest first, unknown still last',
  )
})

test('the network column sorts by the rate the cell actually shows', () => {
  // The cell renders `rxBps` only. Sorting by rx+tx would produce an order the
  // reader cannot verify against the numbers on screen.
  const nodes = [
    host({ alias: 'a', net: { rxBps: 10, txBps: 999999 } }),
    host({ alias: 'b', net: { rxBps: 50, txBps: 1 } }),
  ]
  assert.deepEqual(aliases(sortNodes(nodes, { key: 'net', dir: 'desc' })), ['b', 'a'])
})

test('the alias column sorts by the name on screen and sinks an empty one', () => {
  const nodes = [
    host({ alias: 'bbb' }),
    host({ alias: 'zzz', displayName: 'aaa' }),
    host({ alias: 'mmm', displayName: '' }),
  ]
  assert.deepEqual(
    aliases(sortNodes(nodes, { key: 'alias', dir: 'asc' })),
    ['zzz', 'bbb', 'mmm'],
    'the display name wins, and an empty name is absent data, not a blank first row',
  )
})

test('latency reads low first and uptime reads long first', () => {
  const nodes = [
    host({ alias: 'a', latencyMs: 40, uptimeSec: 10 }),
    host({ alias: 'b', latencyMs: 5, uptimeSec: 900 }),
  ]
  assert.deepEqual(aliases(sortNodes(nodes, { key: 'latency', dir: 'asc' })), ['b', 'a'])
  assert.deepEqual(aliases(sortNodes(nodes, { key: 'uptime', dir: 'desc' })), ['b', 'a'])
  assert.equal(SORT_SPEC.cpu.first, 'desc', 'cpu opens on the busiest host')
  assert.equal(SORT_SPEC.latency.first, 'asc', 'latency opens on the fastest host')
})

test('equal values fall back to the alias, and the input list is left alone', () => {
  const nodes = [
    host({ alias: 'c', cpuPct: 50 }),
    host({ alias: 'a', cpuPct: 50 }),
    host({ alias: 'b', cpuPct: 50 }),
  ]
  const before = aliases(nodes)
  const sorted = sortNodes(nodes, { key: 'cpu', dir: 'desc' })
  assert.deepEqual(aliases(sorted), ['a', 'b', 'c'], 'ties are ordered so a refresh cannot reshuffle them')
  assert.deepEqual(aliases(nodes), before, 'the snapshot array is not reordered in place')
  assert.notEqual(sorted, nodes, 'a new array comes back')
})

test('an order naming a column that no longer exists falls back to the alias', () => {
  // Stored state from an older build can name a column this one does not have. The
  // list still has to come out in a stated order rather than in arrival order.
  const nodes = [host({ alias: 'b' }), host({ alias: 'a' })]
  assert.deepEqual(aliases(sortNodes(nodes, { key: 'expiry', dir: 'asc' })), ['a', 'b'])
  assert.deepEqual(aliases(sortNodes(nodes, { key: 'expiry', dir: 'desc' })), ['b', 'a'])
  assert.deepEqual(aliases(sortNodes(nodes, { key: undefined, dir: 'asc' })), ['a', 'b'])
})

// ── manual order ───────────────────────────────────────────────────────────

test('manual order reads displayIndex ascending, stable on ties', () => {
  const nodes = [
    host({ alias: 'c', displayIndex: 2 }),
    host({ alias: 'a', displayIndex: 0 }),
    host({ alias: 'b', displayIndex: 1 }),
    host({ alias: 'd', displayIndex: undefined }),
    host({ alias: 'e', displayIndex: Number.NaN }),
  ]
  // Missing/NaN read as 0, so they tie at the front, ordered by alias.
  assert.deepEqual(aliases(sortNodes(nodes, { key: 'manual', dir: 'asc' })), ['a', 'd', 'e', 'b', 'c'])
  assert.deepEqual(aliases(sortNodes(nodes, { key: 'manual', dir: 'desc' })), ['a', 'd', 'e', 'b', 'c'],
    'manual has no direction: descending is the same order')
  const before = aliases(nodes)
  sortNodes(nodes, { key: 'manual', dir: 'asc' })
  assert.deepEqual(aliases(nodes), before, 'the snapshot array is not reordered in place')
})

test('manual is the default order and the stored order round-trips', () => {
  assert.deepEqual(DEFAULT_ORDER, { key: 'manual', dir: 'asc' })
  const storage = memoryStorage()
  withStorage(storage, () => {
    assert.deepEqual(readStoredOrder(), { key: 'manual', dir: 'asc' }, 'nothing written yet')

    storeOrder({ key: 'cpu', dir: 'desc' })
    assert.deepEqual(readStoredOrder(), { key: 'cpu', dir: 'desc' }, 'round trip')
    assert.ok(storage.stored.has(ORDER_STORAGE_KEY), 'written under the v2 key')
    assert.ok(!storage.stored.has(LEGACY_ORDER_STORAGE_KEY), 'v1 is never written')
  })
})

test('a stored order naming a dead column or direction falls back to manual', () => {
  const storage = memoryStorage()
  withStorage(storage, () => {
    const write = (value) => storage.stored.set(ORDER_STORAGE_KEY, value)
    write('{ not json')
    assert.deepEqual(readStoredOrder(), { key: 'manual', dir: 'asc' }, 'broken json')
    write('null')
    assert.deepEqual(readStoredOrder(), { key: 'manual', dir: 'asc' }, 'json null')
    write(JSON.stringify({ key: 'actions', dir: 'desc' }))
    assert.deepEqual(readStoredOrder(), { key: 'manual', dir: 'asc' }, 'a column that cannot sort')
    write(JSON.stringify({ key: 'select', dir: 'desc' }))
    assert.deepEqual(readStoredOrder(), { key: 'manual', dir: 'asc' }, 'the checkbox column cannot sort')
    write(JSON.stringify({ key: 'cpu', dir: 'sideways' }))
    assert.deepEqual(readStoredOrder(), { key: 'manual', dir: 'asc' }, 'an unknown direction')
    write(JSON.stringify({ key: 'net', dir: 'desc' }))
    assert.deepEqual(readStoredOrder(), { key: 'net', dir: 'desc' }, 'a valid order survives')
    write(JSON.stringify({ key: 'manual', dir: 'desc' }))
    assert.deepEqual(readStoredOrder(), { key: 'manual', dir: 'asc' }, 'manual has no direction')
  })
})

test('a v1 stored order migrates: the old default becomes manual, a real choice is kept', () => {
  const storage = memoryStorage()
  withStorage(storage, () => {
    const writeLegacy = (value) => storage.stored.set(LEGACY_ORDER_STORAGE_KEY, value)
    writeLegacy(JSON.stringify({ key: 'alias', dir: 'asc' }))
    assert.deepEqual(readStoredOrder(), { key: 'manual', dir: 'asc' }, 'old default → new default')
    writeLegacy(JSON.stringify({ key: 'cpu', dir: 'desc' }))
    assert.deepEqual(readStoredOrder(), { key: 'cpu', dir: 'desc' }, 'a real v1 choice is kept')
    writeLegacy(JSON.stringify({ key: 'alias', dir: 'desc' }))
    assert.deepEqual(readStoredOrder(), { key: 'alias', dir: 'desc' }, 'alias descending is not the default')
    writeLegacy('{ broken')
    assert.deepEqual(readStoredOrder(), { key: 'manual', dir: 'asc' }, 'broken legacy json → manual')
    // A v2 value wins over whatever v1 still holds.
    writeLegacy(JSON.stringify({ key: 'cpu', dir: 'desc' }))
    storage.stored.set(ORDER_STORAGE_KEY, JSON.stringify({ key: 'mem', dir: 'asc' }))
    assert.deepEqual(readStoredOrder(), { key: 'mem', dir: 'asc' })
  })
})

test('normalizeOrder accepts manual and sortable columns only', () => {
  assert.deepEqual(normalizeOrder({ key: 'manual', dir: 'desc' }), { key: 'manual', dir: 'asc' })
  assert.deepEqual(normalizeOrder({ key: 'cpu', dir: 'desc' }), { key: 'cpu', dir: 'desc' })
  assert.equal(normalizeOrder({ key: 'select', dir: 'asc' }), null)
  assert.equal(normalizeOrder({ key: 'actions', dir: 'asc' }), null)
  assert.equal(normalizeOrder({ key: 'cpu', dir: 'up' }), null)
  assert.equal(normalizeOrder(null), null)
  assert.equal(normalizeOrder('cpu'), null)
})

test('a blocked storage does not stop the panel from sorting', () => {
  withStorage({
    getItem() { throw new Error('storage disabled') },
    setItem() { throw new Error('storage disabled') },
  }, () => {
    assert.deepEqual(readStoredOrder(), { key: 'manual', dir: 'asc' })
    assert.doesNotThrow(() => storeOrder({ key: 'mem', dir: 'asc' }))
  })
})

test('moveItem moves one entry and refuses out-of-range or no-op indexes', () => {
  const list = ['a', 'b', 'c', 'd']
  assert.deepEqual(moveItem(list, 0, 2), ['b', 'c', 'a', 'd'], 'down')
  assert.deepEqual(moveItem(list, 3, 1), ['a', 'd', 'b', 'c'], 'up')
  assert.deepEqual(list, ['a', 'b', 'c', 'd'], 'input untouched')
  assert.deepEqual(moveItem(list, 1, 1), list, 'same place is a no-op')
  assert.deepEqual(moveItem(list, -1, 2), list, 'negative from')
  assert.deepEqual(moveItem(list, 0, 9), list, 'to past the end')
  assert.deepEqual(moveItem(list, 1.5, 2), list, 'non-integer')
  assert.notEqual(moveItem(list, 0, 0), list, 'always a fresh array')
})

test('a drag preview equals a move followed by sorting the committed index', () => {
  const nodes = [
    host({ alias: 'a', displayIndex: 0 }),
    host({ alias: 'b', displayIndex: 1 }),
    host({ alias: 'c', displayIndex: 2 }),
  ]
  // Dragging 'a' over 'c' previews with moveItem on the visible list, then commits
  // the resulting alias order as display indexes.
  const preview = moveItem(aliases(nodes), 0, 2)
  assert.deepEqual(preview, ['b', 'c', 'a'])
  const committed = nodes.map((node) => ({ ...node, displayIndex: preview.indexOf(node.alias) }))
  assert.deepEqual(aliases(sortNodes(committed, { key: 'manual', dir: 'asc' })), ['b', 'c', 'a'])
})

// ── order transitions ──────────────────────────────────────────────────────

test('one click per column, the same click reverses, two clicks return', () => {
  assert.deepEqual(nextOrder({ key: 'alias', dir: 'asc' }, 'cpu'), { key: 'cpu', dir: 'desc' })
  assert.deepEqual(nextOrder({ key: 'cpu', dir: 'desc' }, 'cpu'), { key: 'cpu', dir: 'asc' })
  assert.deepEqual(nextOrder({ key: 'cpu', dir: 'asc' }, 'latency'), { key: 'latency', dir: 'asc' })
  assert.deepEqual(nextOrder({ key: 'manual', dir: 'asc' }, 'cpu'), { key: 'cpu', dir: 'desc' },
    'leaving manual starts the column in its natural direction')

  const first = nextOrder({ key: 'alias', dir: 'asc' }, 'status')
  assert.deepEqual(first, { key: 'status', dir: 'asc' }, 'online first on the first click')
  const second = nextOrder(first, 'status')
  assert.deepEqual(second, { key: 'status', dir: 'desc' }, 'offline first on the second')
  assert.deepEqual(nextOrder(second, 'status'), first, 'the third click comes back')
})

test('choosing manual always yields the directionless manual order', () => {
  assert.deepEqual(nextOrder({ key: 'cpu', dir: 'desc' }, 'manual'), { key: 'manual', dir: 'asc' })
  assert.deepEqual(nextOrder({ key: 'manual', dir: 'asc' }, 'manual'), { key: 'manual', dir: 'asc' })
})

// ── country badge ──────────────────────────────────────────────────────────

test('the client and server country lists are the same list', () => {
  assert.deepEqual([...ISO_COUNTRY_CODES], [...SERVER_CODES], 'client copy matches lib/countries.js')
  assert.equal(new Set(ISO_COUNTRY_CODES).size, ISO_COUNTRY_CODES.length, 'no duplicates')
  assert.ok(ISO_COUNTRY_CODES.includes('CN') && ISO_COUNTRY_CODES.includes('US') && ISO_COUNTRY_CODES.includes('SG'))
  assert.equal(normalizeCountry('cn'), 'CN')
  assert.equal(normalizeCountry(' zz '), null, 'server rejects codes outside the list')
  assert.equal(normalizeCountry(42), null)
})

test('flagEmoji turns a code into regional indicators and rejects anything else', () => {
  assert.equal(flagEmoji('CN'), '\u{1F1E8}\u{1F1F3}')
  assert.equal(flagEmoji('us'), '\u{1F1FA}\u{1F1F8}')
  assert.equal(flagEmoji('JP'), '\u{1F1EF}\u{1F1F5}')
  assert.equal(flagEmoji('USA'), '', 'three letters are not a region code')
  assert.equal(flagEmoji(''), '')
  assert.equal(flagEmoji(null), '')
  assert.equal(flagEmoji('1A'), '')
})

test('countryName names the region, and options are labelled "flag name"', () => {
  const cn = countryName('CN')
  assert.ok(typeof cn === 'string' && cn.length > 0, 'some name comes back')
  assert.notEqual(cn, 'CN', 'the runtime knows CN (Intl.DisplayNames is in Node 22)')
  assert.equal(countryName(''), '')
  assert.equal(COUNTRY_OPTIONS.length, ISO_COUNTRY_CODES.length)
  const cnOption = COUNTRY_OPTIONS.find((option) => option.code === 'CN')
  assert.equal(cnOption.name, cn)
  assert.equal(cnOption.label, `\u{1F1E8}\u{1F1F3} ${cn}`)
  assert.ok(COUNTRY_OPTIONS.every((option) => option.label.startsWith('\u{1F1E6}') === false || /\p{Regional_Indicator}{2}/u.test(option.label)))
  const names = COUNTRY_OPTIONS.map((option) => option.name)
  assert.deepEqual(names, [...names].sort((left, right) => left.localeCompare(right)), 'sorted by name')
})

test('countryBadge renders the flag and the name, or nothing when unset', () => {
  assert.equal(countryBadge(host({ country: null })), null)
  assert.equal(countryBadge(host({ country: '' })), null)
  assert.equal(countryBadge(host({ country: undefined })), null)
  const tree = walkTree(countryBadge(host({ country: 'CN' })))
  const root = tree[0]
  assert.equal(root.type, 'span')
  assert.equal(root.props.className, 'fm-country')
  assert.equal(root.props.title, `${countryName('CN')} (CN)`)
  const [flag, name] = tree.filter((node) => node !== root)
  assert.equal(flag.props.className, 'fm-flag')
  assert.equal(flag.children[0], '\u{1F1E8}\u{1F1F3}')
  assert.equal(name.children[0], countryName('CN'))
})

// ── header and wiring ──────────────────────────────────────────────────────

test('an active header announces its direction and hands its column to the click', () => {
  const clicks = []
  const tree = walkTree(SortHeader({
    column: 'cpu',
    order: { key: 'cpu', dir: 'desc' },
    onSort: (key) => clicks.push(key),
  }))
  const [th] = tree.filter((node) => node.type === 'th')
  assert.equal(th.props.scope, 'col')
  assert.equal(th.props.className, 'fm-th on')
  assert.equal(th.props['aria-sort'], 'descending')

  const [button] = tree.filter((node) => node.type === 'button')
  assert.equal(button.props.type, 'button', 'Enter and Space need a real button')
  assert.equal(button.props['data-sort'], 'cpu')
  assert.equal(button.props.title, '点击排序，再次点击反向', 'the fallback dictionary explains the click')

  button.props.onClick()
  assert.deepEqual(clicks, ['cpu'])
})

test('an inactive header says "none" and keeps the neutral arrow', () => {
  const tree = walkTree(SortHeader({
    column: 'mem',
    order: { key: 'cpu', dir: 'asc' },
    onSort: () => {},
  }))
  const [th] = tree.filter((node) => node.type === 'th')
  assert.equal(th.props['aria-sort'], 'none')
  assert.equal(th.props.className, 'fm-th')

  const [arrow] = tree.filter((node) => node.props?.className === 'fm-th-arrow')
  assert.equal(arrow.children[0], '↕', 'the neutral arrow says "this is clickable"')
  assert.equal(arrow.props['aria-hidden'], 'true', 'it is decoration, not content')
})

test('the table header is built from the shared column list', () => {
  assert.ok(
    SOURCE.includes('HOST_COLUMNS.map((column) => ('),
    'the header iterates the shared list',
  )
  assert.ok(SOURCE.includes('h(SortHeader, {'), 'sortable headers are the component')
  assert.equal(
    SOURCE.split("column === 'actions'").length - 1,
    1,
    'the actions column is the one explicit exception',
  )
  assert.ok(SOURCE.includes("column === 'select'"), 'the checkbox column has its own header cell')
  assert.ok(
    SOURCE.includes("className: 'fm-sel-th' }, selectAllBox)"),
    'the select header holds the select-all checkbox',
  )
  assert.doesNotMatch(
    SOURCE,
    /\['alias', 'status', 'os', 'cpu', 'mem', 'disk', 'net', 'load', 'latency', 'uptime', 'actions'\]/,
    'the column list exists once, not twice',
  )
})

test('the toolbar picker offers manual before every sortable column', () => {
  const start = SOURCE.indexOf("className: 'fm-select',", SOURCE.indexOf("t('sort.hint')"))
  assert.notEqual(start, -1)
  const chunk = SOURCE.slice(start, start + 1400)
  const manualAt = chunk.indexOf("h('option', { key: MANUAL_KEY")
  const columnsAt = chunk.indexOf('SORTABLE_COLUMNS.map((key) => (')
  assert.ok(manualAt !== -1 && columnsAt !== -1 && manualAt < columnsAt, 'manual is the first option')
  assert.ok(chunk.includes("t('sort.manual')"), 'manual has a label')
  assert.ok(SOURCE.includes("disabled: order.key === MANUAL_KEY"), 'direction is disabled in manual order')
})

test('the drag grip and the checkbox are wired in the row source', () => {
  assert.ok(SOURCE.includes("'data-drag-handle': node.alias"), 'the grip can be found for refocusing')
  assert.ok(SOURCE.includes('onPointerDown: (event) => props.onGripDown?.(node.alias, event)'), 'pointer drag starts at the grip')
  assert.ok(SOURCE.includes('onKeyDown: (event) => props.onGripKey?.(node.alias, event)'), 'keyboard reorder starts at the grip')
  assert.ok(SOURCE.includes('disabled: !owned'), 'imported hosts cannot be bulk-selected')
  assert.ok(SOURCE.includes("t('select.imported')"), 'the disabled checkbox explains itself')
  assert.ok(SOURCE.includes('indeterminate = someChosen && !allChosen'), 'select-all shows a partial state')
  assert.ok(SOURCE.includes("t('bulk.confirmBody')"), 'bulk delete spells out that history goes too')
  assert.ok(SOURCE.includes('await hostsApi.removeMany(aliases)'), 'bulk delete uses the batch endpoint')
})

test('every sorting, selection, drag and country string exists in both dictionaries', () => {
  // A missing key does not fail loudly: `translate` falls back to the raw key, so
  // an English reader would see the literal text "sort.hint" in the header.
  const zhBlock = SOURCE.slice(SOURCE.indexOf('const zh = {'), SOURCE.indexOf('const en = {'))
  const enBlock = SOURCE.slice(SOURCE.indexOf('const en = {'), SOURCE.indexOf('let translate'))
  assert.ok(zhBlock.length > 0, 'the zh dictionary is in the bundle')
  assert.ok(enBlock.length > 0, 'the en dictionary is in the bundle')

  const keys = [
    ...SORTABLE_COLUMNS.map((column) => `sort.${column}`),
    'sort.hint', 'sort.asc', 'sort.desc', 'empty.clear',
    'sort.manual', 'sort.manualHint', 'col.select',
    'select.all', 'select.row', 'select.imported',
    'bulk.selected', 'bulk.delete', 'bulk.clear', 'bulk.confirmTitle', 'bulk.confirmBody', 'bulk.sep', 'bulk.more',
    'drag.grab', 'drag.blocked', 'drag.failed',
    'meta.country', 'meta.countryNone',
  ]
  for (const key of keys) {
    assert.ok(zhBlock.includes(`'${key}':`), `zh has ${key}`)
    assert.ok(enBlock.includes(`'${key}':`), `en has ${key}`)
  }
  // Every zh key has an en counterpart and the other way round.
  const zhKeys = [...zhBlock.matchAll(/^\s*'([^']+)':/gm)].map((match) => match[1]).sort()
  const enKeys = [...enBlock.matchAll(/^\s*'([^']+)':/gm)].map((match) => match[1]).sort()
  assert.deepEqual(enKeys, zhKeys, 'both dictionaries carry the same keys')
})

import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

const T0 = Date.UTC(2026, 10, 25, 9, 0)
const MIN = 60_000
const iso = (ms: number) => new Date(T0 + ms).toISOString()

const band = (bodyColumns: number) =>
  ({
    plugin: 'usage-band',
    component: 'AbovePrompt',
    surface: 'desktop',
    props: {
      hasSurvey: false,
      isCollapsed: false,
      isWorking: false,
      maxRows: 10,
      bodyColumns,
      scroll: { offset: 0, bodyRows: 10 },
      view: {},
    },
  }) as const

const USAGE_BODY = JSON.stringify({
  five_hour: { utilization: 42, resets_at: iso(134 * MIN) },
  seven_day: { utilization: 84.6, resets_at: iso((4 * 24 + 2) * 60 * MIN) },
  limits: [
    { kind: 'weekly_all', percent: 86, resets_at: iso(MIN), scope: { model: null } },
    { kind: 'weekly_scoped', percent: 100, resets_at: iso(72 * MIN), scope: { model: { display_name: 'Fable' } } },
  ],
})

type Seed = {
  isAuthReady?: () => boolean
  status?: () => number
  store?: Record<string, unknown>
  /** The engine's windows from this session's last response, read at start. */
  engine?: { kind: string; percentUsed: number; resetsAt?: string }[]
}

/** Stands in for the engine and the usage endpoint (5h 42%, Weekly 84.6%, Fable 100%). Counts fetches. */
function seed(on: On, { isAuthReady = () => true, status = () => 200, store = {}, engine = [] }: Seed = {}) {
  const clock = mock.clock(on, { now: T0 })
  mock.store(on, store)
  const fetches = { count: 0 }
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.attach', (_, e) => ({ clientId: e.clientId }))
  on('session.usage', () => ({ value: { startedAt: T0, context: { window: 200_000 }, rateLimits: engine } }))
  on('session.authorize', () => ({ value: isAuthReady() ? { handle: 'h', kind: 'bearer' } : null }))
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('http.fetch', () => {
    fetches.count += 1
    const s = status()
    const headers: Record<string, string> = s === 200 ? {} : { 'retry-after': '120' }
    return { value: { status: s, ok: s === 200, headers, text: s === 200 ? USAGE_BODY : '' } }
  })
  return { clock, fetches }
}

const START = { cwd: '/', surface: 'desktop', isInteractive: true } as const

test('the band loads when the app attaches, before the session starts', async ($, on) => {
  const { clock } = seed(on)
  await $.session.attach({ surface: 'desktop', clientId: 'desktop:default' })
  const ui = await $.ui.mount(band(120))
  await clock.settle()

  expect((await ui.find({ type: 'Text', text: /^42%$/ }))?.text).toBe('42%')
  await ui.unmount()
})

test('drawing the band alone starts the reader (after a reload, or before the first message)', async ($, on) => {
  const { clock } = seed(on)
  const ui = await $.ui.mount(band(120))
  await clock.settle()

  expect((await ui.find({ type: 'Text', text: /^42%$/ }))?.text).toBe('42%')
  await ui.unmount()
})

test('a read made before the login is ready is retried', async ($, on) => {
  let isReady = false
  const { clock } = seed(on, { isAuthReady: () => isReady })
  await $.session.start(START)
  const ui = await $.ui.mount(band(120))
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: /^42%$/ })).toBe(undefined)

  isReady = true
  await clock.advance(30_000)
  expect((await ui.find({ type: 'Text', text: /^42%$/ }))?.text).toBe('42%')
  await ui.unmount()
})

test('a 429 shows the shared reading and waits as told before reading again', async ($, on) => {
  const shared = { at: T0 - 10 * MIN, limits: { fiveHour: { percent: 17, resetsAt: T0 + 60 * MIN }, weekly: null, fable: null } }
  const { clock, fetches } = seed(on, { status: () => 429, store: { usage: shared } })
  await $.session.start(START)
  const ui = await $.ui.mount(band(120))
  await clock.settle()

  expect((await ui.find({ type: 'Text', text: /^17%$/ }))?.text).toBe('17%')
  expect(fetches.count).toBe(1)
  await clock.advance(90_000) // inside the 120 s Retry-After: the minute tick must not read
  expect(fetches.count).toBe(1)
  await clock.advance(31_000)
  expect(fetches.count).toBe(2)
  await ui.unmount()
})

test("one session's reading serves the next without a fetch", async ($, on) => {
  const shared = { at: T0 - 10_000, limits: { fiveHour: { percent: 17, resetsAt: T0 + 60 * MIN }, weekly: null, fable: null } }
  const { clock, fetches } = seed(on, { store: { usage: shared } })
  await $.session.start(START)
  await clock.settle()

  expect(fetches.count).toBe(0)
})

test('after a reload, a newer reply value beats an older shared reading, and a later window beats both', async ($, on) => {
  // Shared (9 min old): 5h 26%, Weekly 90% of a window that has since rolled over.
  const shared = {
    at: T0 - 9 * MIN,
    limits: {
      fiveHour: { percent: 26, resetsAt: T0 + 45 * MIN + 349 },
      weekly: { percent: 90, resetsAt: T0 + 10 * MIN },
      fable: null,
    },
  }
  const { clock } = seed(on, {
    status: () => 429,
    store: { usage: shared },
    engine: [
      { kind: 'five_hour', percentUsed: 31, resetsAt: iso(45 * MIN) },
      { kind: 'seven_day', percentUsed: 2, resetsAt: iso(7 * 24 * 60 * MIN) },
    ],
  })
  await $.session.start(START)
  await clock.settle()

  const ui = await $.ui.mount(band(120))
  expect((await ui.find({ type: 'Text', text: /^31%$/ }))?.text).toBe('31%')
  expect((await ui.find({ type: 'Text', text: /^2%$/ }))?.text).toBe('2%')
  await ui.unmount()
})

test("at start, an older last-reply value loses to the shared reading", async ($, on) => {
  // The 429 keeps the endpoint out: only the shared reading and the start-up windows are in play.
  const shared = { at: T0 - 3 * MIN, limits: { fiveHour: null, weekly: { percent: 16, resetsAt: T0 + 60 * MIN }, fable: null } }
  const { clock } = seed(on, {
    status: () => 429,
    store: { usage: shared },
    engine: [
      { kind: 'five_hour', percentUsed: 18, resetsAt: iso(45 * MIN) },
      { kind: 'seven_day', percentUsed: 15.2, resetsAt: iso(60 * MIN) },
    ],
  })
  await $.session.start(START)
  await clock.settle()

  const ui = await $.ui.mount(band(120))
  expect((await ui.find({ type: 'Text', text: /^16%$/ }))?.text).toBe('16%')
  expect(await ui.find({ type: 'Text', text: /^15%$/ })).toBe(undefined)
  await ui.unmount()
})

test("the engine's 5h and Weekly win over an older endpoint reading", async ($, on) => {
  const { clock } = seed(on)
  await $.session.start(START)
  await clock.settle()
  await $.session.measure({
    context: { window: 200_000 },
    rateLimits: [{ kind: 'five_hour', percentUsed: 50.4, resetsAt: iso(134 * MIN) }],
    changed: ['rateLimits'],
  })
  await clock.settle()

  const ui = await $.ui.mount(band(120))
  expect((await ui.find({ type: 'Text', text: /^50%$/ }))?.text).toBe('50%')
  // Weekly had no engine reading: it keeps the endpoint's, rounded as the popover does.
  expect((await ui.find({ type: 'Text', text: /^85%$/ }))?.text).toBe('85%')
  await ui.unmount()
})

test('the band shows 5h, Weekly and Fable with time left', async ($, on) => {
  const { clock } = seed(on)
  await $.session.start(START)
  await clock.settle()

  const ui = await $.ui.mount(band(120))
  const text = async (re: RegExp) => (await ui.find({ type: 'Text', text: re }))?.text

  expect(await text(/^42%$/)).toBe('42%')
  expect(await text(/2h 14m/)).toBe('2h 14m')
  expect(await text(/^85%$/)).toBe('85%')
  expect(await text(/4d 2h/)).toBe('4d 2h')
  expect(await text(/^100%$/)).toBe('100%')
  expect(await text(/1h 12m/)).toBe('1h 12m')
  // Three bars and three reset icons.
  expect((await ui.findAll({ type: 'Svg' })).length).toBe(6)
  await ui.unmount()
})

test('narrower bands drop bars, then reset times, then stack', async ($, on) => {
  const { clock } = seed(on)
  await $.session.start(START)
  await clock.settle()

  // [bodyColumns, Svgs drawn (bars + icons), reset times shown, dividers shown]
  const cases = [
    [120, 6, 3, 2],
    [80, 3, 3, 2],
    [50, 0, 0, 2],
    [30, 3, 3, 0],
  ] as const

  for (const [columns, svgs, resets, dividers] of cases) {
    const ui = await $.ui.mount(band(columns))
    expect([columns, (await ui.findAll({ type: 'Svg' })).length]).toEqual([columns, svgs])
    expect([columns, (await ui.findAll({ type: 'Text', text: /^\d+[mhd]( \d+[mhd])?$/ })).filter(x => x.text !== '5h').length]).toEqual([columns, resets])
    expect([columns, (await ui.findAll({ type: 'Text', text: /^│$/ })).length]).toEqual([columns, dividers])
    // The percent always stays.
    expect([columns, (await ui.find({ type: 'Text', text: /^42%$/ }))?.text]).toEqual([columns, '42%'])
    await ui.unmount()
  }
})

test('with no readings every window shows a dash', async ($, on) => {
  const { clock } = seed(on, { isAuthReady: () => false })
  await $.session.start(START)
  await clock.settle()

  const ui = await $.ui.mount(band(120))
  const dashes = await ui.findAll({ type: 'Text', text: /^—$/ })
  expect(dashes.length).toBe(3)
  // Three empty bars, no reset icons.
  expect((await ui.findAll({ type: 'Svg' })).length).toBe(3)
  await ui.unmount()
})

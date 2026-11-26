import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, SessionRateLimit } from 'claude-code'

import type { Limits, Reading } from '../types'

// Two sources, both what the app's own "Plan usage limits" popover shows:
// 1. The engine's windows (`five_hour`, `seven_day`), refreshed by every model
//    response at no extra cost: 5h and Weekly after each turn.
// 2. The usage endpoint the popover and /usage read. It is rate limited (429), so
//    it is read rarely, once for all sessions (the reading is shared through
//    $.store), and never sooner than a 429's Retry-After:
//      five_hour, seven_day: { utilization (0–100), resets_at (ISO) }
//      limits[]: the row with kind `weekly_scoped` and model `Fable`: { percent, resets_at }
//    It is Fable's only source, and 5h/Weekly's before the first turn.
// The request carries the session's credential through `$.session.authorize()`;
// the token never reaches this module.
const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage'
const CACHE_KEY = 'usage'
// Shared by every session: no endpoint read before this time (a 429's Retry-After, or backoff).
const BLOCK_KEY = 'blockedUntil'
// The last failed read, kept for diagnosis: { at, error, waitMs }.
const ERROR_KEY = 'lastError'
// The endpoint answers 429 for a long time once polled too often, with a Retry-After of 0
// (seen live: refused for 30+ min after retries 10 s apart). So: at most one read per
// 5 min for all sessions together, as the engine's own /usage does, and long waits after a refusal.
const START_MAX_AGE_MS = 5 * 60_000
const AFTER_TURN_MAX_AGE_MS = 5 * 60_000
const IDLE_MAX_AGE_MS = 10 * 60_000
const FIRST_BACKOFF_MS = 5 * 60_000
const MAX_BACKOFF_MS = 30 * 60_000
// No request was sent (the login wasn't ready): look again soon.
const NO_CREDENTIAL_WAIT_MS = 15_000
const TICK_MS = 60_000
// Two readings whose reset times are this close are of the same window.
const SAME_WINDOW_MS = 5 * 60_000

// Mockup palette, light then dark. The bar and icon are SVG images, which can't
// read the app's theme keys, so they pick their colors by prefers-color-scheme.
type Tone = 'normal' | 'warn' | 'limit' | 'none'
const FILL: Record<Tone, [string, string]> = {
  normal: ['#3D3D3A', '#D9D7CE'],
  warn: ['#B5501C', '#F0915A'],
  limit: ['#B42318', '#F87171'],
  none: ['#E8E6DE', '#3E3E3A'],
}
const TRACK: [string, string] = ['#E8E6DE', '#3E3E3A']
const MUTED: [string, string] = ['#66655F', '#A6A49B']

const BAR_W = 32
const BAR_H = 6

const EMPTY: Limits = { fiveHour: null, weekly: null, fable: null }
const limits = atom({ plugin: 'usage-band', key: 'limits' } as const, EMPTY)
const now = atom({ plugin: 'usage-band', key: 'now' } as const, 0)

/** An endpoint reading as kept in $.store for every session: when it was read, and what. */
type Cached = { at: number; limits: Limits }

// These start over on reload.
let blockedUntil = -Infinity // no endpoint read before this (backoff, Retry-After)
let failures = 0
let isReading = false
let isRetryPending = false
let isStarted = false
let isStarting = false
let hasShownFailure = false

function barSvg(percent: number, tone: Tone): string {
  const w = Math.round((Math.min(100, Math.max(0, percent)) / 100) * BAR_W)
  const [fl, fd] = FILL[tone]
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${BAR_W}" height="${BAR_H}" viewBox="0 0 ${BAR_W} ${BAR_H}">` +
    `<style>.t{fill:${TRACK[0]}}.f{fill:${fl}}@media (prefers-color-scheme: dark){.t{fill:${TRACK[1]}}.f{fill:${fd}}}</style>` +
    `<clipPath id="c"><rect width="${BAR_W}" height="${BAR_H}" rx="3"/></clipPath>` +
    `<g clip-path="url(#c)"><rect class="t" width="${BAR_W}" height="${BAR_H}"/><rect class="f" width="${w}" height="${BAR_H}"/></g></svg>`
  )
}

function resetIconSvg(atLimit: boolean): string {
  const [l, d] = atLimit ? FILL.limit : MUTED
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round">` +
    `<style>path{stroke:${l}}@media (prefers-color-scheme: dark){path{stroke:${d}}}</style>` +
    `<path d="M3 12a9 9 0 1 0 3-6.7"/><path d="M3 4v5h5"/></svg>`
  )
}

function fromWindows(windows: SessionRateLimit[], kind: 'five_hour' | 'seven_day'): Reading | null {
  const w = windows.find(x => x.kind === kind)
  if (!w) return null
  return { percent: w.percentUsed, resetsAt: w.resetsAt ? Date.parse(w.resetsAt) : null }
}

/** A top-level window: null when the account has none. Throws when it is not the expected shape. */
function parseWindow(w: unknown, field: 'five_hour' | 'seven_day'): Reading | null {
  if (w === null || w === undefined) return null
  const { utilization, resets_at } = w as { utilization?: unknown; resets_at?: unknown }
  if (utilization === null) return null
  if (typeof utilization !== 'number') throw new Error(`${field}.utilization is not a number`)
  return { percent: utilization, resetsAt: typeof resets_at === 'string' ? Date.parse(resets_at) : null }
}

type UsageRow = {
  kind?: unknown
  percent?: unknown
  resets_at?: unknown
  scope?: { model?: { display_name?: unknown } | null } | null
}

/** The Fable row of limits[]: null when the account has none. */
function parseFable(rows: unknown): Reading | null {
  if (!Array.isArray(rows)) return null
  const row = (rows as UsageRow[]).find(r => r.kind === 'weekly_scoped' && r.scope?.model?.display_name === 'Fable')
  if (!row) return null
  if (typeof row.percent !== 'number') throw new Error('limits[] Fable row: percent is not a number')
  return { percent: row.percent, resetsAt: typeof row.resets_at === 'string' ? Date.parse(row.resets_at) : null }
}

function parseUsage(text: string): Limits {
  const body = JSON.parse(text) as { five_hour?: unknown; seven_day?: unknown; limits?: unknown }
  return {
    fiveHour: parseWindow(body.five_hour, 'five_hour'),
    weekly: parseWindow(body.seven_day, 'seven_day'),
    fable: parseFable(body.limits),
  }
}

/** The shared reading, or null when there is none or it is not the shape this version writes. */
function parseCached(v: unknown): Cached | null {
  if (typeof v !== 'object' || v === null) return null
  const { at, limits: l } = v as { at?: unknown; limits?: unknown }
  if (typeof at !== 'number' || typeof l !== 'object' || l === null) return null
  return { at, limits: l as Limits }
}

/** Time left, short: 38m · 2h 14m · 4d 2h. */
function timeLeft(ms: number): string {
  const m = Math.max(1, Math.ceil(ms / 60_000))
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h ${m % 60}m`
  return `${Math.floor(h / 24)}d ${h % 24}h`
}

type Fit = 'full' | 'no-bar' | 'compact' | 'stack'

/** What fits in `columns` cells: drop the bars first, then reset times, then stack the windows. */
// chisle: each threshold is the tier's estimated width (≈614, 494, 290 px) over ~7 px a cell, rounded up.
function fitFor(columns: number): Fit {
  if (columns >= 90) return 'full'
  if (columns >= 72) return 'no-bar'
  if (columns >= 44) return 'compact'
  return 'stack'
}

async function tick($: EngineInterface): Promise<void> {
  const t = await $.clock.now()
  await update($, now, () => t)
}

/**
 * The newer of two readings of one limit, with no clock needed: a reading of a later
 * window (its reset time is later) is newer; within one window usage only grows, so the
 * higher percent is newer. Sources stamp a window's reset a little differently, hence the slack.
 */
function newest(a: Reading | null, b: Reading | null): Reading | null {
  if (!a) return b
  if (!b) return a
  const ra = a.resetsAt ?? 0
  const rb = b.resetsAt ?? 0
  if (Math.abs(ra - rb) > SAME_WINDOW_MS) return ra > rb ? a : b
  return a.percent >= b.percent ? a : b
}

/** Merges the engine's 5h and Weekly windows in. */
async function applyEngine($: EngineInterface, windows: SessionRateLimit[]): Promise<void> {
  const fiveHour = fromWindows(windows, 'five_hour')
  const weekly = fromWindows(windows, 'seven_day')
  if (!fiveHour && !weekly) return
  await update($, limits, l => ({ ...l, fiveHour: newest(l.fiveHour, fiveHour), weekly: newest(l.weekly, weekly) }))
}

/** Merges an endpoint reading in: its own, or the one another session shared. */
async function applyCached($: EngineInterface, c: Cached): Promise<void> {
  await update($, limits, l => ({
    fiveHour: newest(l.fiveHour, c.limits.fiveHour),
    weekly: newest(l.weekly, c.limits.weekly),
    fable: newest(l.fable, c.limits.fable),
  }))
}

/**
 * Shows the shared reading, and reads the endpoint when that reading is older than
 * `maxAgeMs` and no backoff holds. A failed read keeps what is shown.
 */
async function refresh($: EngineInterface, maxAgeMs: number): Promise<void> {
  if (isReading) return
  isReading = true
  const t = await $.clock.now()
  try {
    const cached = parseCached(await $.store.get(CACHE_KEY))
    if (cached) await applyCached($, cached)
    const shared = await $.store.get(BLOCK_KEY)
    const until = Math.max(blockedUntil, typeof shared === 'number' ? shared : -Infinity)
    if ((cached && t - cached.at < maxAgeMs) || t < until) return

    // Null until the session holds its credential, which can come after the band first draws.
    const auth = await $.session.authorize()
    if (!auth) throw new ReadError('no first-party credential yet', NO_CREDENTIAL_WAIT_MS)
    const res = await $.http.fetch(USAGE_URL, { auth: auth.handle })
    if (res.status === 429) {
      const raw = res.headers['retry-after']
      const seconds = Number(raw)
      throw new ReadError(
        `usage endpoint answered 429 (retry-after: ${raw ?? 'none'})`,
        Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null,
      )
    }
    if (!res.ok) throw new ReadError(`usage endpoint answered ${res.status}`, null)

    const fresh: Cached = { at: t, limits: parseUsage(res.text) }
    await $.store.set(CACHE_KEY, fresh)
    await applyCached($, fresh)
    failures = 0
  } catch (err) {
    failures += 1
    const asked = err instanceof ReadError ? err.waitMs : null
    const wait = asked ?? Math.min(MAX_BACKOFF_MS, FIRST_BACKOFF_MS * 2 ** (failures - 1))
    blockedUntil = t + wait
    await $.store.set(BLOCK_KEY, blockedUntil)
    await $.store.set(ERROR_KEY, { at: t, error: String(err), waitMs: wait })
    // A 429 is expected now and then: debug only. The first other failure of a load shows in the transcript.
    const isRateLimit = err instanceof ReadError && err.message.includes('429')
    $.ui.log(`usage-band: can't read usage: ${String(err)}`, isRateLimit || hasShownFailure ? { to: 'debug' } : undefined)
    if (!isRateLimit) hasShownFailure = true
    if (!isRetryPending) {
      isRetryPending = true
      $.clock.after(wait, () => {
        isRetryPending = false
        void refresh($, IDLE_MAX_AGE_MS)
      })
    }
  } finally {
    isReading = false
  }
}

class ReadError extends Error {
  constructor(
    message: string,
    readonly waitMs: number | null,
  ) {
    super(message)
  }
}

/**
 * Starts the clock and the first read, once per load: from the band's first draw (the one
 * thing sure to happen after a /reload-plugins and in a new session before its first
 * message), or session.attach / session.start / session.measure, whichever comes first.
 * Counts as started only once a call on `$` worked, so a caller whose `$` can't make calls
 * leaves the next caller free to start.
 */
async function start($: EngineInterface): Promise<void> {
  if (isStarted || isStarting) return
  isStarting = true
  try {
    await tick($)
    isStarted = true
  } catch {
    return
  } finally {
    isStarting = false
  }
  await applyEngine($, (await $.session.usage()).rateLimits)
  $.clock.every(TICK_MS, () => void tick($).then(() => refresh($, IDLE_MAX_AGE_MS)))
  await refresh($, START_MAX_AGE_MS)
}

export const register: Register = on => {
  on('session.start', ($, e, next) => {
    $.clock.after(0, () => void start($))
    return next(e)
  })

  // The desktop app attaches (and draws the band) before the session starts, which
  // waits for the first message: start reading here too. start() runs once.
  on('session.attach', ($, e, next) => {
    $.clock.after(0, () => void start($))
    return next(e)
  })

  // After each turn, and when a window moves a point: take the engine's 5h and Weekly
  // (free), and Fable from the shared reading, read again at most every 2 min.
  // Also starts the clock if neither attach nor start ran since a /reload-plugins.
  on('session.measure', async ($, e, next) => {
    await tick($)
    // Every measurement carries the windows, whichever unit it was raised for: merge them all.
    await applyEngine($, e.rateLimits)
    $.clock.after(0, () => void start($).then(() => refresh($, AFTER_TURN_MAX_AGE_MS)))
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    if (!isStarted) $.clock.after(0, () => void start($))

    const l = await read($, limits)
    const t = await read($, now)
    const elements = $.ui.resolve(e)
    const { Box, Text } = elements
    // The terminal has no Svg: there the bar and icon fall back to text.
    const Svg = 'Svg' in elements ? elements.Svg : undefined

    const fit = fitFor(e.props.bodyColumns)
    const showBar = fit === 'full'
    const showReset = fit !== 'compact'
    const isStacked = fit === 'stack'

    const segment = (label: string, r: Reading | null) => {
      // A window past its reset time has no fresh reading yet.
      const live = r !== null && (r.resetsAt === null || r.resetsAt > t) ? r : null
      const tone: Tone = !live ? 'none' : live.percent >= 100 ? 'limit' : live.percent >= 80 ? 'warn' : 'normal'
      const ink = tone === 'limit' ? 'error' : tone === 'warn' ? 'warning' : undefined
      // Rounded as the app's popover rounds.
      const pctText = live ? `${Math.round(live.percent)}%` : '—'

      const parts = [<Text size="caption" wrap="clip" dimColor>{label}</Text>]
      if (showBar) {
        parts.push(
          Svg ? (
            <Svg source={barSvg(live ? live.percent : 0, tone)} alt={`${label} ${live ? `${pctText} used` : 'no reading'}`} width={BAR_W} height={BAR_H} />
          ) : (
            <Text color={ink} dimColor={!ink}>{'━'.repeat(Math.round((live ? Math.min(100, Math.max(0, live.percent)) : 0) / 100 * 4)).padEnd(4, '─')}</Text>
          ),
        )
      }
      parts.push(<Text size="caption" weight="semibold" tabular wrap="clip" color={ink}>{pctText}</Text>)
      if (showReset && live && live.resetsAt !== null) {
        const atLimit = tone === 'limit'
        parts.push(
          <Box flexDirection="row" alignItems="center" gap="xs" flexShrink={0}>
            {Svg ? <Svg source={resetIconSvg(atLimit)} alt="Resets in" width={12} height={12} /> : <Text dimColor>↻</Text>}
            <Text size="caption" tabular wrap="clip" color={atLimit ? 'error' : undefined} dimColor={!atLimit} weight={atLimit ? 'medium' : undefined}>
              {timeLeft(live.resetsAt - t)}
            </Text>
          </Box>,
        )
      }
      return <Box flexDirection="row" alignItems="center" gap={1} flexShrink={0}>{parts}</Box>
    }

    const divider = <Text size="caption" color="subtle" dimColor>│</Text>
    const five = segment('5h', l.fiveHour)
    const weekly = segment('Weekly', l.weekly)
    const fable = segment('Fable', l.fable)

    // flexWrap: if a tier still runs wider than the band, windows wrap instead of clipping.
    return (
      <Box
        flexDirection={isStacked ? 'column' : 'row'}
        flexWrap="wrap"
        alignItems="center"
        justifyContent="center"
        columnGap={2}
        rowGap="xs"
        paddingX={2}
        paddingY="xs"
        borderStyle="round"
        borderColor="subtle"
        borderDimColor
      >
        {isStacked ? [five, weekly, fable] : [five, divider, weekly, divider, fable]}
      </Box>
    )
  })
}

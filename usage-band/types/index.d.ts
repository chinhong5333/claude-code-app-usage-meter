/** One usage window: percent used (0–100, may pass 100) and when it resets (epoch ms). */
export type Reading = { percent: number; resetsAt: number | null }

export type Limits = {
  fiveHour: Reading | null
  weekly: Reading | null
  fable: Reading | null
}

declare module 'claude-code' {
  interface PluginState {
    'usage-band': { limits: Limits; now: number }
  }
}

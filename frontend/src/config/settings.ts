export interface AppSettings {
  viewMode: 'compact' | 'grid'
  selectedStates: string[]
  selectedInstances: string[]
  selectedLabels: string[]
  fontSize: number
  theme: 'light' | 'system' | 'dark'
  showNormalSubalerts: boolean
  highlightDuration: number
  notificationSound: string
  notificationVolume: number
}

/**
 * Get hardcoded fallback defaults.
 * These are used only if the backend is unavailable.
 * Normally, defaults come from the backend via WebSocket.
 */
export const getFallbackDefaults = (): AppSettings => ({
  viewMode: 'compact',
  selectedStates: ['alerting', 'pending', 'no_data', 'paused', 'silenced', 'ok'],
  selectedInstances: [],
  selectedLabels: [],
  fontSize: 2,
  theme: 'dark',
  showNormalSubalerts: false,
  highlightDuration: 10,
  notificationSound: 'notification-1.mp3',
  notificationVolume: 0.5,
})

export const FONT_SIZE_MIN = 1
export const FONT_SIZE_MAX = 3
export const FONT_SIZE_DEFAULT = 2

/**
 * Text size comes from a user-editable cookie or backend config; it ends up in
 * CSS calc(), so coerce it to a number within the slider range.
 */
export const normalizeFontSize = (value: unknown): number => {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? parseFloat(value) : NaN
  if (!Number.isFinite(n)) return FONT_SIZE_DEFAULT
  return Math.min(FONT_SIZE_MAX, Math.max(FONT_SIZE_MIN, n))
}

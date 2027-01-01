export const THEME_KEY = 'auriga.theme'

export function systemPrefersLight() {
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: light)').matches
}

export function stored() {
  try {
    const v = window.localStorage.getItem(THEME_KEY)
    return v === 'light' || v === 'dark' ? v : null
  } catch {
    return null
  }
}

/** Applies a saved theme choice before first paint. Called from main.jsx. */
export function applySavedTheme() {
  const t = stored()
  if (t) document.documentElement.dataset.theme = t
}


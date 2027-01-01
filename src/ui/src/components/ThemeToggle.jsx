import { useEffect, useState } from 'react'
import { flushSync } from 'react-dom'
import { stored, systemPrefersLight, THEME_KEY } from '@/lib/theme'
import { themeWipe } from '@/lib/motion-kit.js'
import '@/lib/motion-kit.css'

// Night is the default; Day follows the OS setting until the operator picks one.
// The label stays "Day chart" and aria-pressed carries the state, so the control's
// name never changes under assistive tech (or a crawler replaying a path).
// The change spreads from the button like ink (the motion kit's themeWipe). Under reduced motion, or
// without View Transitions, the theme just changes.
export default function ThemeToggle() {
  const [theme, setTheme] = useState(() => stored() || (systemPrefersLight() ? 'light' : 'dark'))

  useEffect(() => {
    if (!stored()) return undefined
    document.documentElement.dataset.theme = theme
    return undefined
  }, [theme])

  const next = theme === 'dark' ? 'light' : 'dark'
  return (
    <button
      type="button"
      aria-pressed={theme === 'light'}
      onClick={(event) => {
        try {
          window.localStorage.setItem(THEME_KEY, next)
        } catch {
          // Storage can be blocked; the choice then lasts until reload.
        }
        // The wipe snapshots the page before and after this callback, so the theme and the icon
        // must both be changed by the time it returns.
        themeWipe(
          () => {
            document.documentElement.dataset.theme = next
            flushSync(() => setTheme(next))
          },
          { from: event.nativeEvent },
        )
      }}
      className="press inline-flex items-center gap-2 rounded-md border border-hairline px-3 py-1.5 text-[13px] text-ink-2 hover:text-ink-1 hover:border-capella-line"
    >
      <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
        {theme === 'light' ? (
          <g fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
            <circle cx="8" cy="8" r="3" />
            <path d="M8 1.5v1.6M8 12.9v1.6M1.5 8h1.6M12.9 8h1.6M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M3.4 12.6l1.1-1.1M11.5 4.5l1.1-1.1" />
          </g>
        ) : (
          <path d="M13 9.5A5.5 5.5 0 0 1 6.5 3a5.5 5.5 0 1 0 6.5 6.5Z" fill="currentColor" />
        )}
      </svg>
      <span className="whitespace-nowrap max-sm:sr-only">Day chart</span>
    </button>
  )
}

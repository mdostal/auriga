import { useEffect, useSyncExternalStore } from 'react'

// A tiny History-API router. Every view has a real URL (/epics/atlas,
// /epics/atlas/stories/atlas-01, /activity), so links can be shared, the
// browser's Back button works, and a hard refresh stays where you were — the
// server already answers any extension-less path with index.html.

// True once the user has moved within the app. Until then, data the server
// inlined into the first page (window.__AURIGA_PRELOAD__) is still current.
let navigated = false
export const hasNavigated = () => navigated
window.addEventListener('popstate', () => {
  navigated = true
})

const listeners = new Set()
const subscribe = (fn) => {
  listeners.add(fn)
  window.addEventListener('popstate', fn)
  return () => {
    listeners.delete(fn)
    window.removeEventListener('popstate', fn)
  }
}
const snapshot = () => window.location.pathname

export function navigate(to, { replace = false } = {}) {
  if (to === window.location.pathname) return
  navigated = true
  window.history[replace ? 'replaceState' : 'pushState']({}, '', to)
  listeners.forEach((fn) => fn())
  window.scrollTo(0, 0)
}

export function usePathname() {
  return useSyncExternalStore(subscribe, snapshot)
}

/** Parses the path into { name, ... }. Anything unknown is { name: 'not-found' }. */
export function parseRoute(pathname) {
  const parts = pathname.split('/').filter(Boolean).map((p) => {
    try {
      return decodeURIComponent(p)
    } catch {
      return p
    }
  })
  if (parts.length === 0 || (parts.length === 1 && parts[0] === 'epics')) return { name: 'board' }
  if (parts[0] === 'activity' && parts.length === 1) return { name: 'activity' }
  if (parts[0] === 'epics' && parts.length === 2) return { name: 'epic', epicId: parts[1] }
  if (parts[0] === 'epics' && parts[2] === 'stories' && parts.length === 4) {
    return { name: 'story', epicId: parts[1], storyId: parts[3] }
  }
  return { name: 'not-found' }
}

export const paths = {
  board: () => '/epics',
  epic: (id) => `/epics/${encodeURIComponent(id)}`,
  story: (epicId, storyId) => `/epics/${encodeURIComponent(epicId)}/stories/${encodeURIComponent(storyId)}`,
  activity: () => '/activity',
}

/** Sets document.title for the current view. */
export function useDocumentTitle(title) {
  useEffect(() => {
    document.title = title ? `${title} · Auriga` : 'Auriga'
  }, [title])
}

import { useCallback, useEffect, useState } from 'react'
import { hasNavigated } from '@/lib/router'

// The server inlines the first page's data as window.__AURIGA_PRELOAD__
// ({ [url]: { status, data } }), so the first render has its content with no
// loading flash or extra request. It is only trusted until the user moves.
function preloaded(url) {
  if (!url || hasNavigated()) return null
  const entry = window.__AURIGA_PRELOAD__?.[url]
  if (!entry) return null
  return entry.status === 404
    ? { data: null, error: null, notFound: true, loading: false }
    : { data: entry.data, error: null, notFound: false, loading: false }
}

/**
 * GET `url` as JSON. Returns { data, error, notFound, loading, reload }.
 * A 404 is reported as `notFound` (a normal outcome for a stale link), any
 * other failure as `error`. Passing a falsy url skips the request.
 */
export function useApi(url) {
  const [state, setState] = useState(
    () => preloaded(url) || { data: null, error: null, notFound: false, loading: Boolean(url) },
  )
  const [nonce, setNonce] = useState(0)

  useEffect(() => {
    if (!url) return undefined
    if (nonce === 0 && preloaded(url)) {
      // Intentional: navigating to a url the server inlined shows that data at once.
      // oxlint-disable-next-line react/set-state-in-effect
      setState(preloaded(url))
      return undefined
    }
    let cancelled = false
    // Intentional: a new url or reload() resets to the loading state before the fetch.
    setState({ data: null, error: null, notFound: false, loading: true })
    fetch(url)
      .then(async (res) => {
        if (res.status === 404) return { notFound: true }
        if (!res.ok) throw new Error(`GET ${url} failed: ${res.status}`)
        return { data: await res.json() }
      })
      .then((result) => {
        if (!cancelled) setState({ data: null, error: null, notFound: false, loading: false, ...result })
      })
      .catch((err) => {
        if (!cancelled) setState({ data: null, error: err.message, notFound: false, loading: false })
      })
    return () => {
      cancelled = true
    }
  }, [url, nonce])

  const reload = useCallback(() => setNonce((n) => n + 1), [])
  return { ...state, reload }
}

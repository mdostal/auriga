import Link from '@/components/Link'

// Loading, empty and error states share one shape: say what happened, then
// give a way out (retry, or a link back), so no state is a dead end.
export function Loading({ what }) {
  return (
    <p role="status" className="text-sm text-ink-2">
      Loading {what}…
    </p>
  )
}

export function Empty({ title, children, action }) {
  return (
    <div className="rounded-md border border-dashed border-hairline bg-panel px-5 py-6 text-sm text-ink-2">
      <p className="font-display text-base text-ink-1 mb-1">{title}</p>
      <div className="max-w-[62ch] leading-relaxed">{children}</div>
      {action}
    </div>
  )
}

export function Failure({ what, message, onRetry, backTo, backLabel }) {
  return (
    <div role="alert" className="rounded-md border border-nova-high bg-nova-high-soft px-5 py-4 text-sm">
      <p className="font-semibold text-nova-high mb-1">Couldn&apos;t load {what}</p>
      <p className="text-ink-2 font-mono text-xs mb-3 break-words">{message}</p>
      <div className="flex flex-wrap items-center gap-3">
        {onRetry && (
          <button
            type="button"
            onClick={onRetry}
            className="press rounded-md bg-capella px-3 py-1.5 text-[13px] font-semibold text-on-capella hover:opacity-90"
          >
            Try again
          </button>
        )}
        {backTo && (
          <Link to={backTo} className="text-link text-[13px]">
            {backLabel}
          </Link>
        )}
      </div>
    </div>
  )
}

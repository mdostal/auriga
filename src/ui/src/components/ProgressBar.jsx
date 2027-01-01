// Stacked story progress for one epic: done / in motion / not started.
export default function ProgressBar({ progress, index = 0 }) {
  const { done = 0, active = 0, pending = 0 } = progress || {}
  const total = done + active + pending
  if (total === 0) return <span className="text-xs text-ink-3">no stories yet</span>
  const label = `${done} of ${total} stories done${active ? `, ${active} in progress` : ''}`
  return (
    <div className="min-w-[120px]">
      <div
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={total}
        aria-valuenow={done}
        aria-valuetext={label}
        className="flex h-1.5 w-full overflow-hidden rounded-full bg-panel border border-hairline-soft"
      >
        <span className={`bar-fill block h-full bg-star-done ${done > 0 && active > 0 ? 'border-r-2 border-panel' : ''}`} style={{ width: `${(done / total) * 100}%`, '--i': index }} />
        <span className="bar-fill block h-full bg-star-progress" style={{ width: `${(active / total) * 100}%`, '--i': index }} />
      </div>
      <p className="mt-1 font-mono text-xs text-ink-2">
        {done}/{total} done{active ? ` · ${active} in progress` : ''}
      </p>
    </div>
  )
}

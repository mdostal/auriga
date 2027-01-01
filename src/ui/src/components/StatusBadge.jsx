import { cn } from '@/lib/utils'
import { statusGroup, statusLabel } from '@/lib/status'

// Status pill: a shape plus the real status word, so it never relies on
// colour alone. Shapes follow the Star Atlas legend — pending (unlit ring),
// planning (open diamond), in progress (burning, pulsing), done (fixed star).
const STYLES = {
  done: 'text-star-done bg-star-done-soft',
  progress: 'text-star-progress bg-star-progress-soft',
  pending: 'text-star-pending bg-star-pending-soft',
  planning: 'text-star-planning bg-star-planning-soft',
}

function Glyph({ group }) {
  const common = { viewBox: '0 0 12 12', width: 10, height: 10, 'aria-hidden': true, focusable: 'false', className: 'shrink-0' }
  if (group === 'done') {
    return (
      <svg {...common}>
        <path d="M6 0.5 7.4 4.6 11.5 6 7.4 7.4 6 11.5 4.6 7.4 0.5 6 4.6 4.6Z" fill="currentColor" />
      </svg>
    )
  }
  if (group === 'progress') {
    return (
      <svg {...common} className="shrink-0 star-live">
        <circle cx="6" cy="6" r="4.5" fill="currentColor" />
      </svg>
    )
  }
  if (group === 'planning') {
    return (
      <svg {...common}>
        <path d="M6 1 11 6 6 11 1 6Z" fill="none" stroke="currentColor" strokeWidth="1.6" />
      </svg>
    )
  }
  return (
    <svg {...common}>
      <circle cx="6" cy="6" r="4.2" fill="none" stroke="currentColor" strokeWidth="1.6" />
    </svg>
  )
}

export default function StatusBadge({ status }) {
  const group = statusGroup(status)
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 font-ui text-[11px] font-semibold uppercase tracking-wide whitespace-nowrap',
        STYLES[group],
      )}
    >
      <Glyph group={group} />
      {statusLabel(status)}
    </span>
  )
}

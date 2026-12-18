import { useState } from 'react'
import { Card, CardContent } from '@/components/ui/card'
import PageHeader from '@/components/PageHeader'
import { Empty, Failure, Loading } from '@/components/StateMessage'
import { useApi } from '@/lib/api'
import { useDocumentTitle } from '@/lib/router'

const INITIAL = 12

const dayFormat = new Intl.DateTimeFormat('en-US', { weekday: 'long', month: 'short', day: 'numeric', year: 'numeric' })
const timeFormat = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' })

function parseDate(iso) {
  const d = iso ? new Date(iso) : null
  return d && !Number.isNaN(d.getTime()) ? d : null
}

function dayKey(item) {
  const d = parseDate(item.date || item.timestamp)
  return d ? dayFormat.format(d) : 'Undated'
}

function When({ item }) {
  const iso = item.date || item.timestamp
  const d = parseDate(iso)
  if (!d) return <span>{iso || 'unknown time'}</span>
  return <time dateTime={d.toISOString()}>{timeFormat.format(d)}</time>
}

function CommitRow({ item, index }) {
  return (
    <li style={{ '--i': index }} className="reveal flex items-start gap-3 rounded-md border border-hairline bg-plate px-4 py-3">
      <span className="mt-0.5 shrink-0 rounded bg-star-done-soft px-2 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-wider text-star-done">commit</span>
      <div className="min-w-0">
        <p className="break-words text-sm text-ink-1">{item.subject}</p>
        <p className="mt-1 text-xs text-ink-2">
          <span className="rounded border border-hairline bg-panel px-1.5 py-0.5 font-mono text-ink-1">{(item.hash || '').slice(0, 7)}</span>
          {' · '}
          <When item={item} />
        </p>
      </div>
    </li>
  )
}

function AuditRow({ item, index }) {
  const a = item.work_artifacts
  // Each work_artifacts field is independently optional, so only the ones present are shown.
  const fragments = a
    ? [
        a.commits != null && `${a.commits} commits`,
        a.files_changed != null && `${a.files_changed} files changed`,
        a.tests_passing != null && `${a.tests_passing} tests passing`,
      ].filter(Boolean)
    : []
  return (
    <li style={{ '--i': index }} className="reveal flex items-start gap-3 rounded-md border border-hairline bg-star-planning-soft px-4 py-3">
      <span className="mt-0.5 shrink-0 rounded px-2 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-wider text-star-planning">audit</span>
      <div className="min-w-0">
        <p className="break-words font-mono text-sm text-ink-1">
          {item.run_id || item.file}
          {item.skill && <span className="text-ink-2"> · {item.skill}</span>}
        </p>
        <p className="mt-1 text-xs text-ink-2"><When item={item} /></p>
        {fragments.length > 0 && (
          <p className="mt-2 flex flex-wrap gap-1.5 text-xs text-star-planning">
            {fragments.map((f) => (
              <span key={f} className="rounded-full border border-hairline bg-plate px-2 py-0.5 font-mono">{f}</span>
            ))}
          </p>
        )}
      </div>
    </li>
  )
}

/**
 * GET /api/activity: real git commits merged with post-run audit records,
 * newest first, grouped by day. The first 12 show; the rest sit behind one button.
 */
export default function ActivityView() {
  useDocumentTitle('Activity')
  const { data: activity, error, loading, reload } = useApi('/api/activity')
  const [expanded, setExpanded] = useState(false)

  const shown = activity ? (expanded ? activity : activity.slice(0, INITIAL)) : []
  const groups = []
  for (const item of shown) {
    const key = dayKey(item)
    const last = groups[groups.length - 1]
    if (last && last.key === key) last.items.push(item)
    else groups.push({ key, items: [item] })
  }

  let n = 0
  return (
    <Card className="route-enter mx-auto w-full max-w-4xl text-left">
      <PageHeader
        eyebrow="Observation log"
        title="Activity"
        description="Real git commits merged with post-run audit records, most recent first."
      />
      <CardContent>
        {error && <Failure what="activity" message={error} onRetry={reload} />}
        {loading && <Loading what="activity" />}
        {!error && activity && activity.length === 0 && (
          <Empty title="Nothing logged yet">
            <p>
              Commits from this repo&apos;s git history and records in{' '}
              <code className="font-mono text-ink-1">.pHive/audits/post-run/</code> show up here as work lands.
            </p>
          </Empty>
        )}
        {!error && activity && activity.length > 0 && (
          <>
            {groups.map((g) => (
              <section key={g.key} aria-label={g.key} className="mb-6 last:mb-0">
                <h2 className="eyebrow mb-2.5">{g.key}</h2>
                <ul className="space-y-2.5">
                  {g.items.map((item, i) => {
                    const key = `${item.type}-${item.file || item.hash || i}`
                    const index = Math.min(n++, 10)
                    return item.type === 'audit'
                      ? <AuditRow key={key} item={item} index={index} />
                      : <CommitRow key={key} item={item} index={index} />
                  })}
                </ul>
              </section>
            ))}
            {activity.length > INITIAL && (
              <button
                type="button"
                onClick={() => setExpanded((v) => !v)}
                className="press mt-2 rounded-md border border-hairline px-3 py-1.5 text-[13px] text-ink-1 hover:border-capella-line"
              >
                {expanded ? 'Show fewer' : `Show ${activity.length - INITIAL} older entries`}
              </button>
            )}
          </>
        )}
      </CardContent>
    </Card>
  )
}

import { Card, CardContent } from '@/components/ui/card'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import PageHeader from '@/components/PageHeader'
import ProgressBar from '@/components/ProgressBar'
import StatusBadge from '@/components/StatusBadge'
import { Empty, Failure, Loading } from '@/components/StateMessage'
import { useApi } from '@/lib/api'
import Link from '@/components/Link'
import { navigate, paths, useDocumentTitle } from '@/lib/router'

function Stat({ value, label }) {
  return (
    <div className="rounded-md border border-hairline-soft bg-panel px-4 py-3">
      <dd className="font-display text-2xl text-ink-1 leading-none">{value}</dd>
      <dt className="mt-1.5 text-[11px] uppercase tracking-[0.12em] text-ink-3">{label}</dt>
    </div>
  )
}

/**
 * The board: every epic under .pHive/epics/ (GET /api/epics) with its story
 * progress. Each epic title is a real link to /epics/:id; the whole row is also
 * clickable for mouse users.
 */
export default function EpicsListView() {
  useDocumentTitle('Epics')
  const { data: epics, error, loading, reload } = useApi('/api/epics')

  const totals = (epics || []).reduce(
    (t, e) => ({
      stories: t.stories + e.story_count,
      done: t.done + (e.progress?.done || 0),
      active: t.active + (e.progress?.active || 0),
    }),
    { stories: 0, done: 0, active: 0 },
  )

  return (
    <Card className="route-enter mx-auto w-full max-w-4xl text-left">
      <PageHeader
        eyebrow="The board"
        title="Epics"
        description="Auriga hands each story to the right AI agent and model, and this board shows where every epic stands. It is read-only: your agents do the routing, this view only shows it."
      />
      <CardContent>
        {error && <Failure what="epics" message={error} onRetry={reload} />}
        {loading && <Loading what="epics" />}
        {!error && epics && epics.length === 0 && (
          <Empty title="No epics yet">
            <p>
              Auriga reads epics from <code className="font-mono text-ink-1">.pHive/epics/&lt;name&gt;/epic.yaml</code>. Plan one
              with <code className="font-mono text-ink-1">/hive:plan</code> in your agent, or point the server at another
              board with <code className="font-mono text-ink-1">AURIGA_PHIVE_ROOT</code>.
            </p>
          </Empty>
        )}
        {!error && epics && epics.length > 0 && (
          <>
            <dl className="mb-6 grid grid-cols-2 gap-3 sm:grid-cols-4">
              <Stat value={epics.length} label="Epics" />
              <Stat value={totals.stories} label="Stories" />
              <Stat value={totals.active} label="In progress" />
              <Stat value={totals.done} label="Done" />
            </dl>
            <Table className="responsive-table">
              <caption className="sr-only">Epics, with status and story progress</caption>
              <TableHeader>
                <TableRow>
                  <TableHead>Epic</TableHead>
                  <TableHead>Title</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Progress</TableHead>
                  <TableHead className="text-right">Stories</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {epics.map((epic, i) => (
                  <TableRow
                    key={epic.id}
                    className="row-link reveal cursor-pointer"
                    style={{ '--i': i }}
                    onClick={(e) => {
                      if (!e.target.closest('a')) navigate(paths.epic(epic.id))
                    }}
                  >
                    <TableCell data-label="Epic" className="font-mono text-xs text-ink-2">{epic.id}</TableCell>
                    <TableCell data-label="Title" className="font-medium text-ink-1">
                      <Link to={paths.epic(epic.id)} className="row-title-link text-link !text-ink-1 !decoration-transparent hover:!decoration-current">
                        {epic.title}
                      </Link>
                      <span aria-hidden="true" className="row-arrow ml-2 text-capella">→</span>
                    </TableCell>
                    <TableCell data-label="Status">
                      <StatusBadge status={epic.status} />
                    </TableCell>
                    <TableCell data-label="Progress">
                      <ProgressBar progress={epic.progress} index={i} />
                    </TableCell>
                    <TableCell data-label="Stories" className="text-right font-mono text-ink-2">{epic.story_count}<span className="sm:hidden">{epic.story_count === 1 ? ' story' : ' stories'}</span></TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </>
        )}
      </CardContent>
    </Card>
  )
}

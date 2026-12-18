import { Card, CardContent } from '@/components/ui/card'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import PageHeader from '@/components/PageHeader'
import StatusBadge from '@/components/StatusBadge'
import { Empty, Failure, Loading } from '@/components/StateMessage'
import ProgressBar from '@/components/ProgressBar'
import { statusGroup } from '@/lib/status'
import { useApi } from '@/lib/api'
import Link from '@/components/Link'
import { navigate, paths, useDocumentTitle } from '@/lib/router'

/** One epic's stories (GET /api/epics/:id). Each story title links to its detail page. */
export default function EpicView({ epicId }) {
  const { data: epic, error, notFound, loading, reload } = useApi(`/api/epics/${encodeURIComponent(epicId)}`)
  const { data: all } = useApi('/api/epics')
  useDocumentTitle(epic ? epic.title : epicId)

  const crumbs = [{ label: 'Epics', to: paths.board() }, { label: epicId }]
  const stories = epic?.stories || []
  const progress = stories.reduce(
    (p, st) => {
      const g = statusGroup(st.status)
      return { ...p, [g === 'done' ? 'done' : g === 'progress' ? 'active' : 'pending']: p[g === 'done' ? 'done' : g === 'progress' ? 'active' : 'pending'] + 1 }
    },
    { done: 0, active: 0, pending: 0 },
  )
  const at = all ? all.findIndex((e) => e.id === epicId) : -1
  const prev = at > 0 ? all[at - 1] : null
  const next = at >= 0 && at < all.length - 1 ? all[at + 1] : null

  return (
    <Card className="route-enter mx-auto w-full max-w-4xl text-left">
      <PageHeader
        crumbs={crumbs}
        eyebrow="Epic"
        title={epic ? epic.title : epicId}
        description={epic?.methodology ? `Method: ${epic.methodology}` : undefined}
      />
      <CardContent>
        {error && <Failure what="this epic" message={error} onRetry={reload} backTo={paths.board()} backLabel="Back to all epics" />}
        {notFound && (
          <Empty
            title="That epic isn't on this board"
            action={<p className="mt-3"><Link to={paths.board()} className="text-link">Back to all epics</Link></p>}
          >
            <p>
              No epic named <code className="font-mono text-ink-1">{epicId}</code> exists under .pHive/epics/. It may have been
              renamed or removed.
            </p>
          </Empty>
        )}
        {loading && <Loading what="stories" />}
        {epic && stories.length === 0 && (
          <Empty title="No stories yet">
            <p>
              This epic is still being planned. Stories appear here as soon as{' '}
              <code className="font-mono text-ink-1">stories/*.yaml</code> files exist.
            </p>
          </Empty>
        )}
        {epic && stories.length > 0 && (
          <div className="mb-5 max-w-sm">
            <ProgressBar progress={progress} />
          </div>
        )}
        {epic && stories.length > 0 && (
          <Table className="responsive-table">
            <caption className="sr-only">Stories in {epic.title}</caption>
            <TableHeader>
              <TableRow>
                <TableHead>Story ID</TableHead>
                <TableHead>Title</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Complexity</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {stories.map((story, i) => (
                <TableRow
                  key={story.id}
                  className="row-link reveal cursor-pointer"
                  style={{ '--i': i }}
                  onClick={(e) => {
                    if (!e.target.closest('a')) navigate(paths.story(epicId, story.id))
                  }}
                >
                  <TableCell data-label="Story ID" className="font-mono text-xs text-ink-2">{story.id}</TableCell>
                  <TableCell data-label="Title" className="text-ink-1">
                    <Link to={paths.story(epicId, story.id)} className="row-title-link text-link !text-ink-1 !decoration-transparent hover:!decoration-current">
                      {story.title}
                    </Link>
                    <span aria-hidden="true" className="row-arrow ml-2 text-capella">→</span>
                  </TableCell>
                  <TableCell data-label="Status">
                    <StatusBadge status={story.status} />
                  </TableCell>
                  <TableCell data-label="Complexity" className="text-ink-2">{story.complexity || '—'}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
        {epic && (prev || next) && (
          <nav aria-label="Other epics" className="mt-6 flex justify-between gap-4 border-t border-hairline-soft pt-4 text-sm">
            {prev ? <Link to={paths.epic(prev.id)} className="text-link">← {prev.title}</Link> : <span />}
            {next ? <Link to={paths.epic(next.id)} className="text-link">{next.title} →</Link> : <span />}
          </nav>
        )}
      </CardContent>
    </Card>
  )
}

import { Card, CardContent } from '@/components/ui/card'
import PageHeader from '@/components/PageHeader'
import StatusBadge from '@/components/StatusBadge'
import DependencyConstellation from '@/components/DependencyConstellation'
import { Empty, Failure, Loading } from '@/components/StateMessage'
import { useApi } from '@/lib/api'
import Link from '@/components/Link'
import { paths, useDocumentTitle } from '@/lib/router'

function Section({ title, children }) {
  return (
    <section>
      <h2 className="eyebrow mb-2.5">{title}</h2>
      {children}
    </section>
  )
}

const none = <p className="text-sm text-ink-2">None.</p>

/**
 * One story's full YAML (GET /api/epics/:epicId/stories/:storyId): status,
 * dependencies, acceptance criteria, cross-cutting concerns, risks and
 * references. Every optional section is guarded so a minimal story still renders.
 */
export default function StoryDetailView({ epicId, storyId }) {
  const { data: story, error, notFound, loading, reload } = useApi(
    `/api/epics/${encodeURIComponent(epicId)}/stories/${encodeURIComponent(storyId)}`,
  )
  useDocumentTitle(story ? story.title : storyId)

  const crumbs = [
    { label: 'Epics', to: paths.board() },
    { label: epicId, to: paths.epic(epicId) },
    { label: storyId },
  ]

  return (
    <Card className="route-enter mx-auto w-full max-w-4xl text-left">
      <PageHeader crumbs={crumbs} eyebrow="Story" title={story ? story.title : storyId} />
      <CardContent className="space-y-8">
        {error && <Failure what="this story" message={error} onRetry={reload} backTo={paths.epic(epicId)} backLabel={`Back to ${epicId}`} />}
        {notFound && (
          <Empty
            title="That story isn't in this epic"
            action={<p className="mt-3"><Link to={paths.epic(epicId)} className="text-link">Back to {epicId}</Link></p>}
          >
            <p>
              No story <code className="font-mono text-ink-1">{storyId}</code> was found under{' '}
              <code className="font-mono text-ink-1">{epicId}</code>.
            </p>
          </Empty>
        )}
        {loading && <Loading what="story" />}

        {story && (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <StatusBadge status={story.status || 'pending'} />
              {story.complexity && (
                <span className="rounded-full border border-hairline px-3 py-1 font-mono text-xs text-ink-2">
                  complexity: {story.complexity}
                </span>
              )}
              {story.methodology && (
                <span className="rounded-full border border-hairline px-3 py-1 font-mono text-xs text-ink-2">
                  method · {story.methodology}
                </span>
              )}
            </div>

            {story.description && (
              <Section title="Log entry">
                <div className="rounded-md border border-hairline border-l-2 border-l-capella bg-plate-raised px-5 py-4">
                  <p className="whitespace-pre-wrap text-sm leading-relaxed text-ink-2">{story.description}</p>
                </div>
              </Section>
            )}

            <Section title="Dependencies">
              {Array.isArray(story.depends_on) && story.depends_on.length > 0 ? (
                <div className="overflow-x-auto rounded-md border border-hairline bg-panel px-5 py-4">
                  <DependencyConstellation storyId={storyId} status={story.status} dependsOn={story.depends_on} />
                </div>
              ) : (
                none
              )}
            </Section>

            <Section title="Acceptance Criteria">
              {Array.isArray(story.acceptance_criteria) && story.acceptance_criteria.length > 0 ? (
                <ul className="flex flex-col gap-2.5">
                  {story.acceptance_criteria.map((ac, i) => (
                    <li
                      key={i}
                      className="reveal flex items-start gap-3 rounded-md border border-hairline bg-plate-raised px-4 py-3 text-sm leading-relaxed text-ink-2"
                      style={{ '--i': i }}
                    >
                      <svg viewBox="0 0 24 24" className="mt-0.5 h-[18px] w-[18px] shrink-0" aria-hidden="true" focusable="false">
                        <circle cx="12" cy="12" r="11" fill="none" stroke="var(--star-done)" strokeWidth="1.4" />
                        <path d="M7 12.5 L10.3 16 L17 8.5" fill="none" stroke="var(--star-done)" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
                      </svg>
                      <span>{ac}</span>
                    </li>
                  ))}
                </ul>
              ) : (
                none
              )}
            </Section>

            <Section title="Cross-Cutting">
              {Array.isArray(story.cross_cutting) && story.cross_cutting.length > 0 ? (
                <div className="space-y-3 rounded-md border border-hairline bg-star-planning-soft px-5 py-4">
                  {story.cross_cutting.map((cc, i) => (
                    <div key={i}>
                      <p className="mb-1 text-[11px] font-semibold uppercase tracking-[0.12em] text-star-planning">{cc.concern}</p>
                      {cc.action && <p className="text-sm leading-relaxed text-ink-2">{cc.action}</p>}
                    </div>
                  ))}
                </div>
              ) : (
                none
              )}
            </Section>

            {Array.isArray(story.risks) && story.risks.length > 0 && (
              <Section title="Risks">
                <ul className="space-y-3">
                  {story.risks.map((risk, i) => (
                    <li key={i} className="rounded-md border border-hairline border-l-[3px] border-l-nova-high bg-nova-high-soft px-5 py-4">
                      {risk.severity && (
                        <p className="mb-1.5 text-[11px] font-semibold uppercase tracking-[0.12em] text-nova-high">{risk.severity} severity</p>
                      )}
                      <p className="text-sm leading-relaxed text-ink-2">{risk.description}</p>
                      {risk.mitigation && (
                        <p className="mt-1 text-sm leading-relaxed text-ink-2">
                          <span className="mr-1.5 text-xs font-semibold uppercase tracking-wide text-nova-low">Mitigation</span>
                          {risk.mitigation}
                        </p>
                      )}
                    </li>
                  ))}
                </ul>
              </Section>
            )}

            {Array.isArray(story.references) && story.references.length > 0 && (
              <Section title="References">
                <ul className="space-y-1">
                  {story.references.map((ref, i) => (
                    <li key={i} className="font-mono text-xs text-ink-2">{ref.path}</li>
                  ))}
                </ul>
              </Section>
            )}
          </>
        )}
      </CardContent>
    </Card>
  )
}

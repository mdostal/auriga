import { useEffect, useRef } from 'react'
import { Card } from '@/components/ui/card'
import PageHeader from '@/components/PageHeader'
import Mark from '@/components/Mark'
import ThemeToggle from '@/components/ThemeToggle'
import ConnectAgent from '@/components/ConnectAgent'
import EpicsListView from '@/views/EpicsListView'
import EpicView from '@/views/EpicView'
import StoryDetailView from '@/views/StoryDetailView'
import ActivityView from '@/views/ActivityView'
import Link from '@/components/Link'
import { paths, parseRoute, useDocumentTitle, usePathname } from '@/lib/router'
import { cn } from '@/lib/utils'

function NavLink({ to, active, children }) {
  return (
    <Link
      to={to}
      aria-current={active ? 'page' : undefined}
      className={cn(
        'press -mb-px border-b-2 px-3 pb-3 pt-1 font-ui text-[14px] transition-colors',
        active ? 'border-capella font-semibold text-capella' : 'border-transparent text-ink-2 hover:text-ink-1',
      )}
    >
      {children}
    </Link>
  )
}

function NotFound() {
  useDocumentTitle('Not found')
  return (
    <Card className="route-enter mx-auto w-full max-w-4xl text-left">
      <PageHeader eyebrow="Off the chart" title="That page isn't on the board" description="The address doesn't match an epic, story or view." />
      <div className="px-6 pb-6">
        <Link to={paths.board()} className="text-link text-sm">Back to all epics</Link>
      </div>
    </Card>
  )
}

function App() {
  const pathname = usePathname()
  const route = parseRoute(pathname)
  const previous = useRef(pathname)

  // After in-app navigation, move focus to the new page's heading so keyboard
  // and screen-reader users land at the top of the new view, not on a stale link.
  useEffect(() => {
    if (previous.current === pathname) return
    previous.current = pathname
    document.getElementById('page-title')?.focus({ preventScroll: true })
  }, [pathname])

  const onBoard = route.name === 'board' || route.name === 'epic' || route.name === 'story'

  return (
    <div className="flex min-h-screen flex-col bg-background px-4 pb-10 pt-8">
      <a href="#main" className="skip-link">Skip to content</a>
      <header className="mx-auto w-full max-w-4xl text-left">
        <div className="mb-6 flex items-center justify-between gap-4">
          <Link to={paths.board()} className="flex items-center gap-3" aria-label="Auriga — home">
            <Mark size={38} />
            <span>
              <span className="block font-display text-[26px] leading-none tracking-tight text-ink-1">Auriga</span>
              <span className="eyebrow mt-1 block !text-xs max-sm:hidden">Pantheon · Router &amp; Dispatch</span>
            </span>
          </Link>
          <div className="flex items-center gap-4">
            <a className="text-link hidden text-sm sm:inline-flex sm:items-center sm:min-h-6" href="https://mdostal.github.io/auriga/" target="_blank" rel="noopener noreferrer">Docs</a>
            <a className="text-link hidden text-sm sm:inline-flex sm:items-center sm:min-h-6" href="https://github.com/mdostal/auriga" target="_blank" rel="noopener noreferrer">GitHub</a>
            <ThemeToggle />
          </div>
        </div>
      </header>
      <div className="sticky top-0 z-20 -mx-4 mb-8 bg-background/95 px-4 backdrop-blur">
        <nav aria-label="Primary" className="mx-auto flex w-full max-w-4xl gap-1 border-b border-hairline">
          <NavLink to={paths.board()} active={onBoard}>Epics</NavLink>
          <NavLink to={paths.activity()} active={route.name === 'activity'}>Activity</NavLink>
        </nav>
      </div>

      <main id="main" className="w-full flex-1">
        {route.name === 'board' && <EpicsListView />}
        {route.name === 'epic' && <EpicView key={route.epicId} epicId={route.epicId} />}
        {route.name === 'story' && <StoryDetailView key={`${route.epicId}/${route.storyId}`} epicId={route.epicId} storyId={route.storyId} />}
        {route.name === 'activity' && <ActivityView />}
        {route.name === 'not-found' && <NotFound />}
      </main>

      <footer className="mx-auto mt-10 w-full max-w-4xl space-y-4 text-left">
        <ConnectAgent />
        <p className="text-xs text-ink-2">
          Read-only dashboard over this repo&apos;s <code className="font-mono text-ink-1">.pHive/</code> state ·{' '}
          <span className="inline-flex items-center gap-2">
            <a className="text-link" href="https://mdostal.github.io/auriga/" target="_blank" rel="noopener noreferrer">Docs</a>
            <span aria-hidden="true">·</span>
            <a className="text-link" href="https://github.com/mdostal/auriga" target="_blank" rel="noopener noreferrer">GitHub</a>
          </span>
        </p>
      </footer>
    </div>
  )
}

export default App

import Link from '@/components/Link'

// Every view starts the same way: an optional breadcrumb, an eyebrow, the one
// <h1> (focused after navigation so screen readers announce the new page),
// and a one-line description.
export default function PageHeader({ crumbs = [], eyebrow, title, description, children }) {
  return (
    <header className="px-6 pt-6 pb-4">
      {crumbs.length > 0 && (
        <nav aria-label="Breadcrumb" className="mb-3">
          <ol className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-ink-2">
            {crumbs.map((c, i) => (
              <li key={c.label} className="flex items-center gap-2">
                {i > 0 && <span aria-hidden="true" className="text-ink-3">/</span>}
                {c.to ? (
                  <Link to={c.to} className="text-link font-mono text-xs">
                    {c.label}
                  </Link>
                ) : (
                  <span aria-current="page" className="font-mono text-xs text-ink-1">
                    {c.label}
                  </span>
                )}
              </li>
            ))}
          </ol>
        </nav>
      )}
      {eyebrow && <p className="eyebrow mb-1.5">{eyebrow}</p>}
      <h1 id="page-title" tabIndex={-1} className="font-display text-2xl font-semibold tracking-tight text-ink-1 focus:outline-none sm:text-[28px]">
        {title}
      </h1>
      {description && <p className="mt-1.5 max-w-[62ch] text-sm text-ink-2">{description}</p>}
      {children}
    </header>
  )
}

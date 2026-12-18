// Charioteer's Pentagon — Auriga's own asterism (Capella, Menkalinan, Theta
// Aurigae, El Nath, Iota Aurigae) drawn as a kite, Capella largest and gold.
// The same mark ships as the favicon (public/favicon.svg) and on the Pages site.
export default function Mark({ size = 36, className = '', title }) {
  return (
    <svg
      viewBox="0 0 100 100"
      width={size}
      height={size}
      className={className}
      role={title ? 'img' : undefined}
      aria-label={title}
      aria-hidden={title ? undefined : true}
      focusable="false"
    >
      <g stroke="var(--capella)" strokeWidth="3.5" strokeLinecap="round" fill="none">
        <path d="M38 30 62 32 66 58 50 82 22 62Z" strokeLinejoin="round" />
      </g>
      <circle cx="38" cy="30" r="9" fill="var(--capella)" />
      <circle cx="62" cy="32" r="5.5" fill="var(--ink-1)" />
      <circle cx="66" cy="58" r="5" fill="var(--ink-1)" />
      <circle cx="50" cy="82" r="5.5" fill="var(--ink-1)" />
      <circle cx="22" cy="62" r="5" fill="var(--ink-1)" />
    </svg>
  )
}

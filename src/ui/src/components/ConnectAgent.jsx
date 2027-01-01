import { useState } from 'react'

// The real one-liner from docs/install.sh (published on GitHub Pages). It
// installs Auriga's CLI and `auriga agent init` registers the MCP server with
// whichever agent CLI is on the machine, so a Claude Code or Codex session can
// query this board directly.
const INSTALL_COMMAND = 'curl -fsSL https://mdostal.github.io/auriga/install.sh | bash'

export default function ConnectAgent() {
  const [copied, setCopied] = useState(false)

  async function copy() {
    try {
      await navigator.clipboard.writeText(INSTALL_COMMAND)
      setCopied(true)
      setTimeout(() => setCopied(false), 1800)
    } catch {
      // Clipboard can be blocked on plain http; the command stays selectable.
    }
  }

  return (
    <details className="group rounded-md border border-hairline bg-plate text-left">
      <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-4 py-3 text-sm text-ink-1">
        <span>
          <span className="font-semibold">Connect an agent</span>
          <span className="text-ink-2"> — let Claude Code or Codex query this board over MCP</span>
        </span>
        <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true" focusable="false" className="shrink-0 transition-transform duration-200 group-open:rotate-90">
          <path d="M4 2 8 6 4 10" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </summary>
      <div className="border-t border-hairline-soft px-4 py-4">
        <div className="flex items-stretch gap-2">
          <pre className="min-w-0 flex-1 overflow-x-auto rounded-sm border border-hairline-soft bg-panel px-3 py-2 font-mono text-[12.5px] text-ink-1">
            {INSTALL_COMMAND}
          </pre>
          <button
            type="button"
            onClick={copy}
            className="press shrink-0 rounded-md border border-hairline px-3 text-[13px] text-ink-1 hover:border-capella-line"
          >
            {copied ? 'Copied' : 'Copy'}
          </button>
        </div>
        <p className="mt-3 max-w-[64ch] text-xs leading-relaxed text-ink-2">
          Installs the <code className="font-mono text-ink-1">auriga</code> CLI, then{' '}
          <code className="font-mono text-ink-1">auriga agent init</code> registers its MCP server with each agent CLI
          it finds. Safe to re-run.
        </p>
        <span role="status" className="sr-only">{copied ? 'Install command copied' : ''}</span>
      </div>
    </details>
  )
}

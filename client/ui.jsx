// Small shared UI pieces. Plain React, no icon fonts, no emoji.
import React from 'react'

export function Button({ kind = 'normal', busy, disabled, onClick, children, title, small, className = '' }) {
  return (
    <button type="button" title={title} className={`lm-btn lm-btn-${kind}${small ? ' lm-btn-sm' : ''} ${className}`} disabled={disabled || busy} onClick={onClick}>
      {busy ? <span className="lm-spin" /> : null}
      {children}
    </button>
  )
}

export function Card({ title, hint, children, actions, className = '' }) {
  return (
    <section className={`lm-card ${className}`}>
      {title ? (
        <header className="lm-card-head">
          <div>
            <h3>{title}</h3>
            {hint ? <p className="lm-muted">{hint}</p> : null}
          </div>
          {actions ? <div className="lm-row">{actions}</div> : null}
        </header>
      ) : null}
      {children}
    </section>
  )
}

export function Progress({ value, big, indeterminate }) {
  const pct = Math.round(Math.min(1, value || 0) * 100)
  return (
    <div className={`lm-progress${big ? ' is-big' : ''}${indeterminate ? ' is-indeterminate' : ''}`} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={indeterminate ? undefined : pct}>
      <div style={{ width: `${pct}%` }} />
    </div>
  )
}

let toastSet = null
export function toast(text, error) {
  toastSet?.({ text, error, at: Date.now() })
}

export function Toaster() {
  const [msg, setMsg] = React.useState(null)
  React.useEffect(() => {
    toastSet = setMsg
    return () => { toastSet = null }
  }, [])
  // An error stays until it is closed: it usually says what to do next, and 7 seconds was not enough to read it.
  React.useEffect(() => {
    if (!msg || msg.error) return undefined
    const t = setTimeout(() => setMsg(null), 3000)
    return () => clearTimeout(t)
  }, [msg])
  if (!msg) return null
  return (
    <div className={`lm-toast${msg.error ? ' is-error' : ''}`} role={msg.error ? 'alert' : 'status'}>
      <span><Text>{msg.text}</Text></span>
      {msg.error ? <button type="button" className="lm-toast-close" onClick={() => setMsg(null)}>知道了</button> : null}
    </div>
  )
}

/** Plain text with any http(s) address turned into a link (the VC++ runtime message carries a download address). */
export function Text({ children }) {
  const parts = String(children ?? '').split(/(https?:\/\/[^\s，。）)]+)/g)
  return parts.map((part, i) => (i % 2 ? <a key={i} href={part} target="_blank" rel="noreferrer">{part}</a> : part))
}

/** Run an async action and show its error as a toast. */
export async function attempt(fn, ok) {
  try {
    const out = await fn()
    if (ok) toast(ok)
    return out
  } catch (err) {
    toast(err.message || String(err), true)
    return null
  }
}

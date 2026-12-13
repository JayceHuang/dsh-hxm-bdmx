// A note in the chat's input box while the local model is resting (unloaded after a while without a message): the
// next message loads it again, so the first reply takes longer than usual and should not look like a hang.
import React from 'react'
import { get } from './api.js'
import { useLocalChosen } from './suggest.jsx'

const ASK_EVERY_MS = 8000
// Once a note is showing, the next change is the one the user is waiting on (a message sent, the model read back
// in): ask more often so the note keeps up. It is a request to this computer that reads one field.
const ASK_NOTED_MS = 2000
const NOTES = {
  resting: { text: '休息中，发消息会自动唤醒', tip: '本地模型有一阵没用了，先把内存让了出来。直接发消息就会自动唤醒，第一条回复要多等一会儿，之后恢复正常。' },
  waking: { text: '正在唤醒，这一条回复会慢一些', tip: '正在把本地模型重新读进内存，读完就开始回答，不用重发。之后的回复恢复正常速度。' },
}

/** Asked only while this conversation uses the local model and the window is in front; an older host has no such route. */
function useRest(on) {
  const [rest, setRest] = React.useState(null)
  React.useEffect(() => {
    if (!on) { setRest(null); return undefined }
    let live = true
    const ask = () => {
      if (document.visibilityState !== 'visible') return
      get('sleep').then(r => { if (live) setRest(NOTES[r.rest] ? r.rest : null) }).catch(() => { if (live) setRest(null) })
    }
    ask()
    const t = setInterval(ask, rest ? ASK_NOTED_MS : ASK_EVERY_MS)
    document.addEventListener('visibilitychange', ask)
    return () => { live = false; clearInterval(t); document.removeEventListener('visibilitychange', ask) }
  }, [on, Boolean(rest)])
  return rest
}

/** Drawn with inline styles, the page's stylesheet is not loaded in the chat. */
export function ChatResting({ sessionId, directoryOf }) {
  const note = NOTES[useRest(useLocalChosen(sessionId, directoryOf))]
  if (!note) return null
  return (
    <span title={note.tip} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, height: 28, padding: '0 8px', fontSize: 13, whiteSpace: 'nowrap', opacity: 0.72, cursor: 'help' }}>
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M13 9.5A5.5 5.5 0 1 1 6.5 3a4.3 4.3 0 0 0 6.5 6.5z" />
      </svg>
      <span>{note.text}</span>
    </span>
  )
}

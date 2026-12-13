// "提建议": the one place in the plugin to tell the publisher what is missing or broken. Opened from the button at
// the top of the page. Sent only when the user presses the button; what goes along is spelled out above it.
import React from 'react'
import { post } from './api.js'
import { Button, Card, toast } from './ui.jsx'

// Kept while the page lives, so closing the card (or a failed send) does not lose what was typed.
const draft = { need: '', contact: '' }
// Blanks and invisible characters are dropped when sending, not while typing: changing the text under a Chinese input
// method that is still composing breaks the composition.
const clean = v => v.replace(/[\s\p{C}]/gu, '')

// The button in the chat's input box asks for the form while the page may not be on screen yet: the wish is
// kept here until the page takes it, and a page that is already open is told at once.
let wanted = false
const waiting = new Set()
export function requestSuggest() {
  wanted = true
  waiting.forEach(fn => fn())
}
/** Whether the form was asked for from outside the page; asking clears the wish. */
export function takeSuggestRequest() {
  const was = wanted
  wanted = false
  return was
}
export function onSuggestRequest(fn) {
  waiting.add(fn)
  return () => waiting.delete(fn)
}

/** The provider id our model is registered under in DSH (src/link.js). */
const PROVIDER = 'local-model'
const nothing = () => () => {}

/** Whether this conversation is set to the local model. False where DSH has no model directory. */
export function useLocalChosen(sessionId, directoryOf) {
  // A conversation that is just being opened may have no model directory yet: look again a few times instead of
  // keeping the empty answer for as long as the conversation is on screen.
  const [store, setStore] = React.useState(null)
  React.useEffect(() => {
    let tries = 0
    const look = () => {
      const found = directoryOf(sessionId)?.store || null
      setStore(found)
      if (found || ++tries >= 10) clearInterval(t)
    }
    const t = setInterval(look, 1000)
    look()
    return () => clearInterval(t)
  }, [sessionId, directoryOf])
  const subscribe = React.useCallback(fn => (store ? store.subscribe(fn) : nothing()), [store])
  return React.useSyncExternalStore(subscribe, () => store?.getSnapshot()?.current?.provider === PROVIDER)
}

/**
 * The entry in the chat's input box, left of the model picker, shown only while this conversation is set to the local
 * model: someone chatting with an online model has nothing to tell us. It only opens the plugin page with the form
 * showing. Drawn with inline styles, the page's stylesheet is not loaded here.
 * `directoryOf(sessionId)` returns DSH's per-conversation model directory, or null where DSH has none.
 */
export function ChatSuggest({ sessionId, directoryOf, onOpen }) {
  const local = useLocalChosen(sessionId, directoryOf)
  const [hover, setHover] = React.useState(false)
  if (!local) return null
  const style = {
    display: 'inline-flex', alignItems: 'center', gap: 4, height: 28, padding: '0 8px', border: 'none', borderRadius: 8, cursor: 'pointer',
    font: 'inherit', fontSize: 13, whiteSpace: 'nowrap', color: 'inherit', opacity: hover ? 1 : 0.72,
    background: hover ? 'var(--ds-color-fill-hover, rgba(127,127,127,.14))' : 'transparent',
  }
  return (
    <button type="button" style={style} title="给「本地模型」插件提建议" onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)} onClick={onOpen}>
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M2.5 3.5h11v7.5H7l-3 2.5V11H2.5z" />
        <path d="M5.5 6.3h5M5.5 8.3h3" />
      </svg>
      <span>提建议</span>
    </button>
  )
}

export function Suggest({ onClose }) {
  const [need, setNeed] = React.useState(draft.need)
  const [contact, setContact] = React.useState(draft.contact)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  draft.need = need
  draft.contact = contact
  const send = async () => {
    setBusy(true)
    setError('')
    try {
      await post('suggest', { need, contact: clean(contact) })
      draft.need = ''
      toast('收到了，谢谢。我们看过之后会联系你')
      onClose()
    } catch (err) {
      // The page is new but the host half is still the old version (updated, DSH not restarted): it has no such route.
      setError(err.status === 404 ? '插件刚更新过，要完全退出 DeepSeek Harness 再打开，才能发送。你写的内容先复制一份。' : err.message || '没有发出去，过一会儿再试')
      setBusy(false)
    }
  }
  return (
    <Card title="给本地模型插件提建议" hint="想要什么功能、哪里不好用、哪个模型跑不起来，都可以写在这里，我们每一条都会看。这里是插件作者收，不是 DeepSeek 官方。" actions={<Button small kind="ghost" disabled={busy} onClick={onClose}>收起</Button>}>
      <textarea className="lm-sources lm-need" rows={4} maxLength={2000} placeholder="比如：希望能支持某个模型；下载到一半总是失败；想要某个功能" value={need} onChange={e => setNeed(e.target.value)} />
      <label className="lm-row lm-wrap">
        <span className="lm-label">联系方式</span>
        <input className="lm-wechat" maxLength={80} placeholder="微信号或邮箱，填一个就行" value={contact} onChange={e => setContact(e.target.value)} />
      </label>
      <p className="lm-small lm-muted">点「发送」后，你写的内容和联系方式会发到 bdmx.ai，一起发送的还有插件版本、系统类型和芯片架构、芯片或显卡型号、内存和显存大小，方便我们看懂问题。联系方式只用来回复你，不会公开。不发送对话内容和文件。</p>
      {error ? <p className="lm-small lm-warn" role="alert">{error}</p> : null}
      <div className="lm-row">
        <Button kind="primary" busy={busy} disabled={!need.trim() || clean(contact).length < 2} onClick={send}>发送</Button>
        {need.length >= 1800 ? <span className="lm-small lm-muted">{need.length} / 2000 字，写不下的话分两次发</span> : null}
      </div>
    </Card>
  )
}

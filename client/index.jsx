// dsh-hxm-bdmx browser half: sidebar entry + the "本地模型" page.
import React from 'react'
import { get, isRunning, post } from './api.js'
import { Hero } from './hero.jsx'
import { SystemCheck } from './checkup.jsx'
import { MemoryAsk } from './memory.jsx'
import { JobProgress } from './models.jsx'
import { ModelPicker } from './picker.jsx'
import { Settings } from './settings.jsx'
import { Links } from './share.jsx'
import { ChatResting } from './resting.jsx'
import { ChatSuggest, onSuggestRequest, requestSuggest, Suggest, takeSuggestRequest } from './suggest.jsx'
import css from './styles.css'
import { attempt, Button, Card, Toaster, toast } from './ui.jsx'
import { UpdateNotice } from './update.jsx'
import { Callout } from './viz.jsx'

const PANEL_ID = 'local-model'

function useDeskState() {
  const [state, setState] = React.useState(null)
  const [error, setError] = React.useState('')
  const reload = React.useCallback(async (refresh) => {
    try {
      setState(await get('state', refresh ? { refresh: '1' } : undefined))
      setError('')
    } catch (err) {
      setError(err.message)
    }
  }, [])
  // A download that waits for the user's Quark client may take hours: nothing else has to stand still for it.
  const busy = Boolean(state?.jobs?.some(j => isRunning(j) && !j.waiting))
  const quick = busy || Boolean(state?.jobs?.some(j => isRunning(j) && j.kind === 'pick')) // the user is at it right now
  React.useEffect(() => { reload() }, [reload])
  // Each look re-reads every model's files on disk: not while the window is in the background (as resting.jsx), and
  // at once when it comes back, so nothing shown is stale.
  React.useEffect(() => {
    const look = () => { if (document.visibilityState === 'visible') reload() }
    const t = setInterval(look, quick ? 1500 : 6000)
    document.addEventListener('visibilitychange', look)
    return () => { clearInterval(t); document.removeEventListener('visibilitychange', look) }
  }, [quick, reload])
  return { state, error, reload, busy }
}

const TAB_KEY = 'dsh-local-model:tab'
function readTab() {
  try { return window.localStorage.getItem(TAB_KEY) === 'uncensored' ? 'uncensored' : 'official' } catch { return 'official' }
}

/** The two kinds of builds, kept apart: the official list stays clean, the other one is a deliberate click away. */
function Tabs({ tab, onChange }) {
  return (
    <div className="lm-tabs" role="tablist">
      {[['official', '官方版'], ['uncensored', '去拒答版']].map(([key, name]) => (
        <button key={key} type="button" role="tab" aria-selected={tab === key} className={[tab === key ? 'is-on' : '', key === 'uncensored' ? 'is-unc' : ''].filter(Boolean).join(' ')} onClick={() => onChange(key)}>{name}</button>
      ))}
    </div>
  )
}

/** Shown once, before any uncensored build is listed: what they are, what to expect, and a plain yes. */
function UncensoredIntro({ reload }) {
  return (
    <Card title="去拒答版是什么">
      <p className="lm-muted">它们是社区作者在千问官方模型上修改出来的版本，去掉了「拒绝回答」的限制，俗称越狱版。大小和对应的官方版差不多。</p>
      <Callout tone="warn" title="用之前要知道">
        可能生成不当内容，用在什么场合请自己把关。只能从夸克网盘下载，要先装好夸克的客户端。大的要下 30G 左右，没有夸克会员的网盘放不下。
      </Callout>
      <div className="lm-row">
        <Button kind="primary" onClick={() => attempt(() => post('settings', { showUncensored: true })).then(reload)}>我了解了，显示去拒答版</Button>
      </div>
    </Card>
  )
}

/** Where the code lives. Asking for a star is the one thing a happy user can do for an open-source plugin. */
const SOURCE_URL = 'https://github.com/JayceHuang/dsh-hxm-bdmx'

function StarIcon() {
  return (
    <svg className="lm-star" width="13" height="13" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <path d="M8 1.3l2 4.3 4.7.6-3.5 3.2.9 4.6L8 11.7l-4.1 2.3.9-4.6L1.3 6.2 6 5.6z" />
    </svg>
  )
}

function GearIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="8" cy="8" r="2.1" />
      <path d="M8 1.6v1.7M8 12.7v1.7M1.6 8h1.7M12.7 8h1.7M3.5 3.5l1.2 1.2M11.3 11.3l1.2 1.2M3.5 12.5l1.2-1.2M11.3 4.7l1.2-1.2" />
    </svg>
  )
}

function Page({ goChat }) {
  const { state, error, reload, busy } = useDeskState()
  const [settingsOpen, setSettingsOpen] = React.useState(false)
  // Open at once when the page was reached through the 提建议 entry in the chat's input box.
  const [suggestOpen, setSuggestOpen] = React.useState(takeSuggestRequest)
  React.useEffect(() => onSuggestRequest(() => { takeSuggestRequest(); setSuggestOpen(true) }), [])
  const [tab, setTab] = React.useState(readTab)
  const changeTab = (next) => {
    setTab(next)
    try { window.localStorage.setItem(TAB_KEY, next) } catch {}
  }

  // The host answers { short } instead of starting when other programs hold the memory this model needs.
  const [memAsk, setMemAsk] = React.useState(null)
  const start = React.useCallback((id, force = false) => attempt(() => post('model/start', { id, force })).then((r) => {
    if (!r) return // the request failed and said so: a question that is open stays open
    // Asked again and still short: without a word the box would look as if the button did nothing.
    setMemAsk((cur) => {
      if (r.short && cur?.id === id) toast('内存还是不够，再关掉一些软件试试', true)
      return r.short ? { id, short: r.short } : null
    })
    return reload()
  }), [reload])

  if (!state) {
    return <div className="lm-root"><style>{css}</style><div className="lm-empty">{error ? <><p>本地模型页面加载失败：{error}</p><Button onClick={() => reload()}>重试</Button></> : <><span className="lm-spin" /> 正在检测这台电脑</>}</div></div>
  }
  const supported = state.support?.ok !== false
  // The host half only reloads when DSH restarts; the page reloads with a refresh. A host that started before this
  // page was built (or that is too old to say when it started) is running older code than the page.
  const staleHost = !(state.hostStartedAt >= __LM_BUILT_AT__)
  // Each tab lists its own kind only. The uncensored tab starts with an explanation until the user says yes
  // (an uncensored build that is already installed is listed either way, so it can be stopped or deleted).
  const models = state.models.filter(m => Boolean(m.uncensored) === (tab === 'uncensored'))
  const pick = tab === 'uncensored' ? state.recommendedUncensored : state.recommended
  const needIntro = tab === 'uncensored' && !state.settings.showUncensored && !models.length
  // "查看详情" on the computer line describes the model in play: running, else being prepared, else this tab's pick.
  const preparing = state.jobs.find(j => isRunning(j) && (j.key === 'server' || j.autoStart))
  const focusId = (state.server.running && state.server.modelId) || preparing?.target || pick
  const focus = state.models.find(m => m.id === focusId && m.fit?.budgetBytes !== undefined)
  const ideal = state.models.find(m => m.id === state.ideal)
  return (
    <div className="lm-root">
      <style>{css}</style>
      <div className="lm-body">
        <div className="lm-stack">
          <header className="lm-row lm-wrap">
            <div className="lm-grow">
              <h2>本地模型</h2>
              <p className="lm-muted">本地模型交流站 <a href="https://bdmx.ai" target="_blank" rel="noreferrer">bdmx.ai</a>，内有免费交流群。插件已开源，<a href={SOURCE_URL} target="_blank" rel="noreferrer">源码在 GitHub</a>，好用就点个 <StarIcon /> 支持一下。</p>
            </div>
            <span className="lm-small lm-muted" title="插件版本">v{__LM_VERSION__}</span>
            {/* Shown on an unsupported computer too: those users have the most to say. */}
            <Button className="lm-gear" onClick={() => setSuggestOpen(v => !v)}>提建议</Button>
            {supported ? <Button className="lm-gear" onClick={() => setSettingsOpen(v => !v)}><GearIcon />设置</Button> : null}
          </header>

          {suggestOpen ? <Suggest onClose={() => setSuggestOpen(false)} /> : null}
          {supported ? <UpdateNotice /> : null}
          {staleHost ? <Callout tone="warn" title="插件更新了，重启 DeepSeek Harness 后才完整生效">现在看到的是新页面，但后台还是旧版本，部分新功能暂时用不了。完全退出 DeepSeek Harness 再打开就好，正在运行的模型会自动重新启动。</Callout> : null}
          {error ? (
            <div className="lm-row lm-wrap lm-stale">
              <span className="lm-grow lm-small">和 DSH 的连接断了（{error}），下面显示的是上一次读到的状态。</span>
              <Button small onClick={() => reload()}>重试</Button>
            </div>
          ) : null}

          {/* Opens right under the button that opened it, not at the far end of the page. */}
          {supported && settingsOpen ? <Settings state={state} reload={reload} onClose={() => setSettingsOpen(false)} /> : null}

          {memAsk ? <MemoryAsk ask={memAsk} name={state.models.find(m => m.id === memAsk.id)?.name || memAsk.id} onRecheck={() => start(memAsk.id)} onForce={() => start(memAsk.id, true)} onCancel={() => setMemAsk(null)} /> : null}

          <SystemCheck state={state} focus={supported ? focus : null} onRecheck={() => reload(true)} />

          <Hero state={state} reload={reload} busy={busy} onStart={start} goChat={goChat} />

          {supported ? <Tabs tab={tab} onChange={changeTab} /> : null}
          {supported && needIntro ? <UncensoredIntro reload={reload} /> : null}
          {supported && tab === 'uncensored' && models.length ? <p className="lm-small lm-warn">去拒答版由社区作者在官方文件上修改，可能生成不当内容。</p> : null}
          {supported && tab === 'official' && ideal && state.recommended && ideal.id !== state.recommended ? <p className="lm-small lm-warn">按内存这台电脑能用更好的「{ideal.name}」，但硬盘放不下，所以先推荐了小一号的。腾出空间后在「查看详情」里重新检测。</p> : null}
          {supported && !needIntro && models.length ? <ModelPicker state={state} models={models} pick={pick} busy={busy} reload={reload} onStart={start} /> : null}
          {/* The switch is off but one is installed, so the explanation page with its button never shows: say that there are more. */}
          {supported && tab === 'uncensored' && models.length && !state.settings.showUncensored && state.hiddenUncensored > 0 ? (
            <p className="lm-small lm-muted">这里只列出了已经下载的。还有 {state.hiddenUncensored} 个去拒答版没有显示，<button type="button" className="lm-link" onClick={() => attempt(() => post('settings', { showUncensored: true })).then(reload)}>全部显示</button>。</p>
          ) : null}

          {state.jobs.filter(j => j.key === 'runtime').slice(0, 1).map(j => <JobProgress key={j.id} job={j} onChanged={reload} />)}

          <Links links={state.links} />
        </div>
      </div>
      <Toaster />
    </div>
  )
}

function PanelIcon({ size = 16 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
      <rect x="2" y="3" width="12" height="8" rx="1.5" />
      <path d="M5.5 14h5M8 11v3M5 7h2M9 7h2" />
    </svg>
  )
}

export const inject = ['slots']

export function apply(ctx) {
  // Leave the plugin page for the chat. uiWorkspace.startSession opens the new-conversation page and puts the text in
  // the input box without sending it (the built-in "new plugin" and "new task" buttons do the same). Both services are
  // looked up when clicked instead of injected, so a DSH without them still loads the page.
  const goChat = (prompt) => {
    const workspace = ctx.get('uiWorkspace')
    if (typeof workspace?.startSession === 'function') return workspace.startSession(undefined, prompt ? { prompt, whenDraftExists: 'append' } : undefined)
    const layout = ctx.get('layout')
    if (typeof layout?.selectPanel === 'function') return layout.selectPanel(null)
    toast('点左上角的「新会话」就可以开始对话')
  }
  const Panel = () => <Page goChat={goChat} />
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID }, Panel))
  ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: PANEL_ID,
    order: 7,
    label: () => '本地模型',
  }, PanelIcon)), 'dsh-hxm-bdmx: sidebar entry')
  // A way to reach us from the chat, in the input box left of the model picker, while the conversation uses the local
  // model. A DSH without this slot never calls back, and one without the model directory shows nothing: the button
  // on the plugin page is there either way.
  const openSuggest = () => {
    requestSuggest()
    try { ctx.get('layout')?.selectPanel?.(PANEL_ID) } catch { toast('点左边的「本地模型」，再点右上角的「提建议」') }
  }
  const directoryOf = (sessionId) => {
    try { return ctx.get('modelDirectories')?.directoryFor?.(sessionId) || null } catch { return null }
  }
  const Entry = ({ sessionId }) => <><ChatResting sessionId={sessionId} directoryOf={directoryOf} /><ChatSuggest sessionId={sessionId} directoryOf={directoryOf} onOpen={openSuggest} /></>
  ctx.effect(() => ctx.slots.inject('conversation.input.right', () => ctx.slots.register({ name: 'conversation.input.right', id: `${PANEL_ID}-suggest` }, Entry)), 'dsh-hxm-bdmx: chat entries')
}

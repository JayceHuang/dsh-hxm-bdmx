// Settings, opened from the button at the top of the page: which models to show, what may go online, port, log.
import React from 'react'
import { get, post } from './api.js'
import { SharePreview } from './share.jsx'
import { UpdateSetting } from './update.jsx'
import { attempt, Button, Card } from './ui.jsx'

/** Minutes without a message before the model rests (the host accepts exactly these). */
const IDLE = [[10, '10 分钟'], [15, '15 分钟'], [30, '30 分钟'], [60, '1 小时'], [120, '2 小时'], [0, '从不']]
const CONTEXT = [[0, '自动'], [32768, '32K'], [65536, '64K'], [131072, '128K']]

export function Settings({ state, reload, onClose }) {
  const [port, setPort] = React.useState(String(state.settings.port))
  const [log, setLog] = React.useState(null)
  const [sources, setSources] = React.useState((state.settings.ownSources || []).join('\n'))
  const savedSources = (state.settings.ownSources || []).join('\n')
  React.useEffect(() => { setPort(String(state.settings.port)) }, [state.settings.port])
  const save = patch => attempt(() => post('settings', patch), '已保存，下次启动模型时生效').then(reload)
  const showLog = async () => {
    const r = await attempt(() => get('log'))
    if (r) setLog(r.log || '还没有日志')
  }
  return (
    <Card title="设置" actions={<Button small kind="ghost" onClick={onClose}>收起</Button>}>
      <label className="lm-row lm-wrap">
        <span className="lm-label">去拒答版</span>
        <input type="checkbox" checked={state.settings.showUncensored} onChange={e => attempt(() => post('settings', { showUncensored: e.target.checked })).then(reload)} />
        <span className="lm-small lm-muted">在页面顶部的「去拒答版」分页里列出去拒答版（俗称越狱版）和它们的推荐。关掉后那个分页只留一页说明。「官方版」分页里的推荐始终是官方版。它们由社区作者修改，去掉了拒绝回答的限制，可能生成不当内容，用在什么场合请自己把关。</span>
      </label>
      <label className="lm-row lm-wrap">
        <span className="lm-label">思考模式</span>
        <input type="checkbox" checked={state.settings.thinking} onChange={e => save({ thinking: e.target.checked })} />
        <span className="lm-small lm-muted">打开后模型会先想一想再回答，复杂问题更靠谱，但每次要多等一会儿。两个面壁模型不受这个开关影响，一直开着：关着时它们整理文件会出错。</span>
      </label>
      <label className="lm-row lm-wrap">
        <span className="lm-label">对话长度</span>
        <select className="lm-idle" value={String(state.settings.context ?? 0)} onChange={e => save({ context: Number(e.target.value) })}>
          {CONTEXT.map(([v, name]) => <option key={v} value={v}>{name}</option>)}
        </select>
        <span className="lm-small lm-muted">一次对话能记住多少内容。默认由插件按这台电脑的内存来定，一般不用改。选得越大越占内存和显存：这台电脑放不下时，下面的模型会变成「能跑但慢」或「跑不动」。改了之后，把正在运行的模型停止再启动才生效。</span>
      </label>
      <label className="lm-row lm-wrap">
        <span className="lm-label">空闲休息</span>
        <select className="lm-idle" value={String(state.settings.idleMinutes ?? 15)} onChange={e => save({ idleMinutes: Number(e.target.value) })}>
          {IDLE.map(([v, name]) => <option key={v} value={v}>{name}</option>)}
        </select>
        <span className="lm-small lm-muted">这么久没用，模型会自己把占着的内存和显存让出来，电脑不用一直扛着它。下次发消息时自动重新加载，第一条回复要多等几秒到几十秒，不用回这个页面点任何东西。选「从不」就一直占着内存，随时秒回。</span>
      </label>
      <label className="lm-row lm-wrap">
        <span className="lm-label">默认模型</span>
        <input type="checkbox" checked={state.settings.makeDefault} onChange={e => save({ makeDefault: e.target.checked })} />
        <span className="lm-small lm-muted">启动后把本地模型设成 DSH 的默认模型。关掉的话，要在对话框的模型选择里手动选「本地模型」。</span>
      </label>
      <label className="lm-row lm-wrap">
        <span className="lm-label">联网更新</span>
        <input type="checkbox" checked={state.catalog?.online !== false} onChange={e => attempt(() => post('settings', { onlineCatalog: e.target.checked })).then(reload)} />
        <span className="lm-small lm-muted">每隔几小时从 bdmx.ai 读一次最新的模型列表，有新模型不用重装插件。只是读取，不发送这台电脑的任何信息。{state.catalog?.issuedAt ? `当前列表更新于 ${new Date(state.catalog.issuedAt).toLocaleDateString()}。` : '现在用的是插件自带的列表。'}</span>
      </label>
      <div className="lm-row lm-wrap lm-top">
        <span className="lm-label">埋点</span>
        <input type="checkbox" checked={state.settings.shareBench !== false} onChange={e => attempt(() => post('settings', { shareBench: e.target.checked }), e.target.checked ? '已开启埋点' : '已关闭埋点，不再发送').then(reload)} />
        <span className="lm-small lm-muted lm-grow">默认开启，关掉就是关闭埋点，之后不再发送。埋点是为了收集本地模型和硬件配置的兼容信息，方便我们跟踪和修复 bug。具体是：模型第一次启动后会测一次速，结果连同这台电脑的配置（芯片和显卡型号、内存和显存大小、Windows 上内存的代数、频率和条数、系统类型）匿名发到 bdmx.ai 并公开汇总，帮别人选模型；N 卡会带上测速时显卡的功耗和温度；模型没能启动时发送原因的类别。不发送对话内容、文件名、用户名和账号。</span>
        <div className="lm-full"><SharePreview /></div>
      </div>
      {state.settings.showUncensored ? (
        <div className="lm-row lm-wrap lm-top">
          <span className="lm-label">下载源</span>
          <textarea className="lm-grow lm-sources" rows={2} placeholder="https://你的镜像地址（一行一个，最多 3 个）" value={sources} onChange={e => setSources(e.target.value)} />
          <Button small disabled={sources.trim() === savedSources} onClick={() => attempt(() => post('settings', { ownSources: sources.split('\n') }), '已保存，下次下载时生效').then(reload)}>保存</Button>
          <span className="lm-small lm-muted lm-full">去拒答版选「海外直连」时从 Hugging Face 下载，国内可能很慢。如果你有自己的镜像或公司代理（和 Hugging Face 同样的地址格式），填在这里，下载时会先试它。每个文件下载后都会核对校验值，地址填错了也不会装上错误的文件。</span>
        </div>
      ) : null}
      <label className="lm-row lm-wrap">
        <span className="lm-label">端口</span>
        <input className="lm-port" value={port} onChange={e => setPort(e.target.value)} />
        <Button small disabled={port === String(state.settings.port)} onClick={() => save({ port: Number(port) })}>保存</Button>
        <span className="lm-small lm-muted">默认 18080。被别的软件占用时会自动换成后面一个空闲的，一般不用改。{state.server.running ? `现在用的是 ${state.server.port}，地址 http://127.0.0.1:${state.server.port}/v1，对话长度 ${state.server.context / 1024}K。` : ''}</span>
      </label>
      <div className="lm-row lm-wrap">
        <span className="lm-label">文件位置</span>
        <code className="lm-small">{state.dataRoot}</code>
        <Button small kind="ghost" onClick={() => attempt(() => post('open-folder'))}>打开</Button>
      </div>
      <div className="lm-row lm-wrap">
        <span className="lm-label">推理引擎</span>
        <span className="lm-small lm-muted">llama.cpp b{state.runtime.build}，{state.runtime.installed ? '已安装' : '第一次启动模型时自动安装'}</span>
        <Button small kind="ghost" onClick={showLog}>查看运行日志</Button>
      </div>
      {log !== null ? <pre className="lm-log">{log}</pre> : null}
      <UpdateSetting />
      <div className="lm-row lm-wrap">
        <span className="lm-label">插件版本</span>
        <span className="lm-small lm-muted">{__LM_VERSION__}，页面更新于 {new Date(__LM_BUILT_AT__).toLocaleString()}{state.hostStartedAt ? `，后台启动于 ${new Date(state.hostStartedAt).toLocaleString()}` : '，后台是旧版本（重启 DeepSeek Harness 后更新）'}</span>
      </div>
    </Card>
  )
}

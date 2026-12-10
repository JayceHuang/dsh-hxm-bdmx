// Advanced settings, folded by default: port, thinking mode, data folder, engine log.
import React from 'react'
import { get, post } from './api.js'
import { SharePreview } from './share.jsx'
import { attempt, Button, Card } from './ui.jsx'

export function Settings({ state, reload }) {
  const [open, setOpen] = React.useState(false)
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
  if (!open) return <Button kind="ghost" small onClick={() => setOpen(true)}>高级设置</Button>
  return (
    <Card title="高级设置" actions={<Button small kind="ghost" onClick={() => setOpen(false)}>收起</Button>}>
      <label className="lm-row lm-wrap">
        <span className="lm-label">端口</span>
        <input className="lm-port" value={port} onChange={e => setPort(e.target.value)} />
        <Button small disabled={port === String(state.settings.port)} onClick={() => save({ port: Number(port) })}>保存</Button>
        <span className="lm-small lm-muted">默认 18080。被别的软件占用时会自动换成后面一个空闲的，一般不用改。{state.server.running ? `现在用的是 ${state.server.port}，地址 http://127.0.0.1:${state.server.port}/v1，对话长度 ${state.server.context / 1024}K。` : ''}</span>
      </label>
      <label className="lm-row lm-wrap">
        <span className="lm-label">思考模式</span>
        <input type="checkbox" checked={state.settings.thinking} onChange={e => save({ thinking: e.target.checked })} />
        <span className="lm-small lm-muted">打开后模型会先想一想再回答，复杂问题更靠谱，但每次要多等一会儿。</span>
      </label>
      <label className="lm-row lm-wrap">
        <span className="lm-label">默认模型</span>
        <input type="checkbox" checked={state.settings.makeDefault} onChange={e => save({ makeDefault: e.target.checked })} />
        <span className="lm-small lm-muted">启动后把本地模型设成 DSH 的默认模型。关掉的话，要在对话框的模型选择里手动选「本地模型」。</span>
      </label>
      <label className="lm-row lm-wrap">
        <span className="lm-label">去拒答版</span>
        <input type="checkbox" checked={state.settings.showUncensored} onChange={e => attempt(() => post('settings', { showUncensored: e.target.checked })).then(reload)} />
        <span className="lm-small lm-muted">在模型列表里显示去拒答版（俗称越狱版）。它们由社区作者修改，去掉了拒绝回答的限制，可能生成不当内容，用在什么场合请自己把关。</span>
      </label>
      <label className="lm-row lm-wrap">
        <span className="lm-label">联网更新</span>
        <input type="checkbox" checked={state.catalog?.online !== false} onChange={e => attempt(() => post('settings', { onlineCatalog: e.target.checked })).then(reload)} />
        <span className="lm-small lm-muted">每隔几小时从 bdmx.ai 读一次最新的模型列表，有新模型不用重装插件。只是读取，不发送这台电脑的任何信息。{state.catalog?.issuedAt ? `当前列表更新于 ${new Date(state.catalog.issuedAt).toLocaleDateString()}。` : '现在用的是插件自带的列表。'}</span>
      </label>
      <div className="lm-row lm-wrap lm-top">
        <span className="lm-label">分享测速</span>
        <input type="checkbox" checked={state.settings.shareBench === true} onChange={e => attempt(() => post('settings', { shareBench: e.target.checked }), e.target.checked ? '已开启分享' : '已关闭，不再发送').then(reload)} />
        <span className="lm-small lm-muted lm-grow">默认关闭。打开后，把这台电脑的配置和测速结果匿名发到 bdmx.ai 并公开展示，帮别人选模型。不发送对话内容、文件名、用户名和账号。</span>
        <div className="lm-full"><SharePreview /></div>
      </div>
      {state.settings.showUncensored ? (
        <div className="lm-row lm-wrap lm-top">
          <span className="lm-label">下载源</span>
          <textarea className="lm-grow lm-sources" rows={2} placeholder="https://你的镜像地址（一行一个，最多 3 个）" value={sources} onChange={e => setSources(e.target.value)} />
          <Button small disabled={sources.trim() === savedSources} onClick={() => attempt(() => post('settings', { ownSources: sources.split('\n') }), '已保存，下次下载时生效').then(reload)}>保存</Button>
          <span className="lm-small lm-muted lm-full">去拒答版只在海外的 Hugging Face 上有，国内下载很慢。如果你有自己的镜像或公司代理（和 Hugging Face 同样的地址格式），填在这里，下载时会先试它。每个文件下载后都会核对校验值，地址填错了也不会装上错误的文件。</span>
        </div>
      ) : null}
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
    </Card>
  )
}

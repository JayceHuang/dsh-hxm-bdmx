// The MCP tools WorkBuddy's assistant can call, and the plain-Chinese text it reads back to the user.
const GB = 1024 ** 3
const gb = b => `${(b / GB).toFixed(b >= 10 * GB ? 0 : 1)}G`

/** The same warning the DSH page shows before starting (client/memory.jsx), for the chat to pass on. */
function shortText(name, s) {
  const head = s.kind === 'commit'
    ? `没有启动：Windows 还能分给程序的内存额度（内存加虚拟内存）只剩约 ${gb(s.freeBytes)}，「${name}」要约 ${gb(s.plannedBytes)}，现在启动多半会一启动就退出、没有任何提示。请用户先关掉用不到的软件；如果关掉或调小过「虚拟内存（页面文件）」，在系统设置里改回「自动管理」。`
    : `没有启动：别的软件现在占着约 ${gb(s.usedBytes)} 内存，能给模型的只剩约 ${gb(s.freeBytes)}，「${name}」要用约 ${gb(s.plannedBytes)}，直接启动回答会非常慢，电脑也会跟着卡。请用户先关掉用不到的软件（浏览器多余的标签页、别的 AI 软件、游戏、剪辑软件）。`
  return `${head}用户关好后再调用一次 local_model_setup；用户看过这段提醒仍坚持现在启动，就带上 force: true 再调用。`
}
const pct = j => (j.total > 0 ? `${Math.floor((j.done / j.total) * 100)}%` : '')

/** Text for jobs still running, and the latest finished one of each model. */
function jobLines(jobs, models) {
  const lines = []
  for (const j of jobs.filter(x => x.status === 'running')) {
    const speed = j.speed > 0 ? `，每秒 ${(j.speed / 1024 ** 2).toFixed(1)}MB` : ''
    const left = j.speed > 0 && j.total > j.done ? `，约 ${Math.ceil((j.total - j.done) / j.speed / 60)} 分钟` : ''
    lines.push(`- 进行中：${j.label}，${j.message}${pct(j) ? ` ${pct(j)}` : ''}${speed}${left}${j.autoStart ? '（完成后自动启动）' : ''}`)
    const share = j.via === 'quark' && !j.arrived && models.find(m => m.id === j.target)?.quark
    if (share) lines.push(`  夸克网页：${share}`)
  }
  const seen = new Set()
  for (const j of jobs.filter(x => x.status !== 'running')) {
    if (seen.has(j.key)) continue
    seen.add(j.key)
    if (j.status === 'error') lines.push(`- 失败：${j.label}：${j.error}`)
    else if (Date.now() - j.endedAt < 10 * 60_000) lines.push(`- ${j.status === 'cancelled' ? '已取消' : '已完成'}：${j.label}${j.status === 'done' ? `，${j.message}` : ''}`)
  }
  return lines
}

function serverLine(s, models, link) {
  if (!s.running) return s.error ? `没有在运行（上次停止的原因：${s.error}）` : '没有在运行'
  const name = models.find(m => m.id === s.modelId)?.name || s.modelId
  if (!s.ready) return `${name} 正在启动`
  const rest = s.rest === 'resting' ? '，空闲中已让出内存，下一条消息会自动唤醒（第一条回复会慢几秒）' : ''
  const inWb = link?.registered ? `，已加到 WorkBuddy 的模型列表：「${link.name}」` : '，但还没加到 WorkBuddy 的模型列表'
  return `${name} 正在运行（上下文 ${Math.round(s.context / 1024)}K）${inWb}${rest}`
}

/** The whole picture: this computer, what runs, what is going on, every model and how it fits. */
export function overviewText(st, link) {
  const hw = st.hardware
  const card = hw.gpu.kind === 'apple' ? `${hw.gpu.name}，${gb(hw.ramBytes)} 统一内存`
    : hw.gpu.vramBytes > 0 ? `${hw.gpu.name} 显卡 ${gb(hw.gpu.vramBytes)}，内存 ${gb(hw.ramBytes)}` : `只能用处理器（${hw.cpu}），内存 ${gb(hw.ramBytes)}`
  const out = [`电脑：${card}${st.freeBytes ? `，硬盘剩余 ${gb(st.freeBytes)}` : ''}`]
  if (!st.support.ok) out.push(`不支持：${st.support.reason}`)
  out.push(`本地模型：${serverLine(st.server, st.models, link)}`)
  const jobs = jobLines(st.jobs, st.models)
  if (jobs.length) out.push('任务：', ...jobs)
  const rec = st.models.find(m => m.id === st.recommended)
  out.push(rec ? `推荐：${rec.name}（id: ${rec.id}，${rec.fit.label}）` : '推荐：这台电脑没有能跑的模型')
  out.push('', '模型列表（id｜名字｜这台电脑上｜需要内存｜文件大小｜状态）：')
  for (const m of st.models) {
    const state = m.installed ? '已下载' : m.found ? `电脑里已有（${m.found.label}），可直接用` : m.missingBytes < m.diskBytes ? `下载了一部分，还差 ${gb(m.missingBytes)}` : '未下载'
    const flags = [m.id === st.recommended ? '推荐' : '', m.uncensored ? '去拒答版' : '', m.tested ? '' : '速度未实测', !m.fitsDisk && !m.installed ? '硬盘放不下' : '', m.needsUpdate ? '需要新版插件' : ''].filter(Boolean)
    out.push(`- ${m.id}｜${m.name}${m.grade ? ` ${m.grade}` : ''}｜${m.fit.label}｜${gb(m.fit.needBytes)}｜${gb(m.diskBytes)}｜${state}${flags.length ? `｜${flags.join('，')}` : ''}`)
    if (m.fit.level === 'no') out.push(`  跑不动的原因：${m.fit.reason}`)
  }
  if (st.hiddenUncensored > 0) out.push(`（另有 ${st.hiddenUncensored} 个去拒答版没列出，用户明确要的话用 local_model_settings 打开 show_uncensored）`)
  out.push(`模型存放位置：${st.dataRoot}`)
  return out.join('\n')
}

export const TOOLS = [
  {
    name: 'local_model_overview',
    description: '查看本地模型的全部情况：这台电脑的配置、每个模型在这台电脑上能不能跑（流畅/能跑/能跑但慢/跑不动）、推荐哪个、哪些已下载或电脑里已有、正在运行的模型、下载进度。用户问本地模型相关的任何事，先调用它。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'local_model_setup',
    description: '一步装好并启动一个本地模型：已下载就直接启动；电脑里已有（LM Studio、Ollama 等下载过）就导入；否则从网上下载（官方版走魔搭；去拒答版只能由用户自己从夸克网盘下，会返回一个链接和要做的两步，原样告诉用户，下完自动装好），下载完自动启动，启动后自动加到 WorkBuddy 的模型列表。下载在后台进行，关掉这个对话也不会中断，用 local_model_progress 查进度。不填 model_id 就用推荐的模型。',
    inputSchema: {
      type: 'object',
      properties: {
        model_id: { type: 'string', description: 'local_model_overview 里列出的 id；不填就用推荐的' },
        folder: { type: 'string', description: '可选：用户自己下载的模型文件所在的文件夹，填了就从这里导入，不下载' },
        force: { type: 'boolean', description: '上次返回内存不够的提醒、用户看过后仍坚持启动时才填 true' },
      },
    },
  },
  {
    name: 'local_model_pick_file',
    description: '在用户的电脑上弹出系统的选择文件窗口，让用户自己点中已经下好的模型文件（.gguf），核对通过就装好并启动。用户说「我自己选文件」「文件我下好了」「夸克下到别的文件夹了」，或者找不到文件在哪、不会填文件夹时用。它不会等用户选完就返回，用户选好以后用 local_model_progress 看结果。',
    inputSchema: { type: 'object', properties: { model_id: { type: 'string', description: '这个文件是哪个模型的；不填就是正在等夸克下载的那个' } } },
  },
  {
    name: 'local_model_progress',
    description: '查看下载、导入、启动的进度，以及模型是否已在运行。wait_seconds 可以等一会儿再返回（最多 50 秒），有变化会提前返回。',
    inputSchema: { type: 'object', properties: { wait_seconds: { type: 'number', description: '最多等多少秒，0 到 50，默认 0' } } },
  },
  {
    name: 'local_model_stop',
    description: '停止正在运行的本地模型，把内存还给电脑，并从 WorkBuddy 的模型列表里撤下。只在用户明确要停止时调用。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'local_model_cancel',
    description: '取消正在进行的下载、导入或启动。下载取消后已下的部分会保留，之后可以接着下。',
    inputSchema: { type: 'object', properties: { model_id: { type: 'string', description: '要取消哪个模型的任务；不填就取消全部' } } },
  },
  {
    name: 'local_model_delete',
    description: '删除一个已下载的模型文件，腾出硬盘空间。会真的删文件，只在用户明确要删除时调用，删除前先跟用户确认是哪一个。',
    inputSchema: { type: 'object', properties: { model_id: { type: 'string' } }, required: ['model_id'] },
  },
  {
    name: 'local_model_settings',
    description: '改本地模型的设置。show_uncensored：是否列出社区做的去拒答版（可能生成不当内容，用户明确要求才打开）；idle_minutes：多少分钟没用就让出内存（0 表示不让，可选 0、10、15、30、60、120）；thinking：是否开深度思考（更慢；面壁模型一直开着，不受它影响）；share_bench：是否匿名分享测速结果，默认关；daily_count：每天最多一次的匿名使用统计，默认开，用户不想发就关掉，关掉后不再发送。改 thinking 或 idle_minutes 后要重新启动模型才生效。',
    inputSchema: {
      type: 'object',
      properties: {
        show_uncensored: { type: 'boolean' },
        idle_minutes: { type: 'number' },
        thinking: { type: 'boolean' },
        quark_dir: { type: 'string', description: '夸克客户端把文件下到哪个文件夹（从夸克下载时插件在这里等文件）' },
        share_bench: { type: 'boolean', description: '是否把这台电脑的配置和模型测速结果匿名分享给 bdmx.ai（帮别人判断什么电脑能跑什么），默认关，用户明确同意才打开' },
        daily_count: { type: 'boolean', description: '是否每天最多一次向 bdmx.ai 报一个匿名计数（插件版本、系统类型和芯片架构、显卡后端、每月更换的随机编号、来自 WorkBuddy 版的标记），用来统计有多少人在用；不含对话、文件和账号。默认开，用户要求关就填 false' },
      },
    },
  },
]

/** Small models write a yes or no as text. Anything else goes on as it is, and the daemon refuses it. */
const flag = v => (v === 'true' ? true : v === 'false' ? false : v)
const sleep = ms => new Promise(r => setTimeout(r, ms))
/** What changes worth waking for: a job's status or step, the server becoming ready. Not byte counts. */
const signature = st => JSON.stringify([st.server.running, st.server.ready, st.server.modelId, st.jobs.map(j => [j.id, j.status, j.message])])

/** @param {import('./client.js').DaemonClient} daemon */
export async function callTool(daemon, name, args = {}) {
  const state = () => daemon.get('state')
  const link = () => daemon.get('link').catch(() => null)
  switch (name) {
    case 'local_model_overview':
      return overviewText(await state(), await link())
    case 'local_model_setup': {
      const st = await state()
      if (!st.support.ok) return st.support.reason
      const id = args.model_id || st.recommended
      const m = st.models.find(x => x.id === id)
      if (!m) return id ? `没有 id 为 ${id} 的模型（去拒答版要先打开 show_uncensored）。先调用 local_model_overview 看可选的 id。` : '这台电脑没有能跑的模型。'
      if (!m.fit.context) return `${m.name} 用不了：${m.fit.reason}`
      const warn = m.fit.level === 'no' ? `注意：${m.name} 在这台电脑上跑不动（${m.fit.reason}），仍按用户要求继续。\n` : ''
      let job
      if (args.folder) job = (await daemon.post('model/import', { id, dir: args.folder, autoStart: true })).job
      else if (m.installed) {
        const r = await daemon.post('model/start', { id, force: args.force === true })
        if (r.short) return shortText(m.name, r.short)
        job = r.job
        // Only one start at a time: while another model is starting, that one's job comes back instead.
        if (job.target !== id) return `现在正在启动另一个模型（${st.models.find(x => x.id === job.target)?.name || job.target}），等它好了再换成 ${m.name}。`
      }
      else if (m.found) job = (await daemon.post('model/import', { id, autoStart: true })).job
      else if (m.uncensored && !m.quark) return `${m.name} 的夸克分享暂时用不了，现在没法下载，请过几天再试。用户手里已有文件的话，可以用 folder 导入。`
      else job = (await daemon.post('model/download', { id, autoStart: true, via: m.uncensored ? 'quark' : '' })).job
      if (args.folder && job.kind === 'download') return `${m.name} 正在下载或安装，这次没有从文件夹导入。当前：${job.message}。用 local_model_progress 查进度。`
      if (job.kind === 'download' && job.via === 'quark') {
        return `${warn}请用户照着做：\n1. 打开 ${m.quark} ，登录夸克，点「下载」按钮。\n2. 夸克问存到哪里时，选${st.quarkFolder.text}。存到了别处也没关系，下完后说一声「我自己选文件」，就用 local_model_pick_file 弹出窗口让用户选（也可以用 local_model_settings 的 quark_dir 改文件夹）。\n${m.quarkNeeds}\n下完会自动核对、启动并加到 WorkBuddy 的模型列表。`
      }
      const what = args.folder ? `从 ${args.folder} 导入` : m.installed ? '启动' : m.found ? `从${m.found.label}导入（不用重新下载）` : `从魔搭下载（${gb(m.missingBytes)}）`
      return `${warn}已开始：${m.name}，${what}，完成后自动启动并加到 WorkBuddy 的模型列表。任务在后台运行，关掉这个对话也不会中断。当前：${job.message}。用 local_model_progress 查进度。`
    }
    case 'local_model_pick_file': {
      const st = await state()
      if (!st.support.ok) return st.support.reason
      const id = args.model_id || st.jobs.find(j => j.status === 'running' && j.via === 'quark' && !j.arrived)?.target
      if (!id) return '先问用户这个文件是哪个模型的，再带上 model_id 调用一次。id 用 local_model_overview 查。'
      const m = st.models.find(x => x.id === id)
      if (!m) return `没有 id 为 ${id} 的模型（去拒答版要先打开 show_uncensored）。先调用 local_model_overview 看可选的 id。`
      if (m.installed) return `${m.name} 已经装好了，不用再选文件。要启动就调用 local_model_setup。`
      const { job } = await daemon.post('model/pick', { id, autoStart: true })
      return `请用户现在看屏幕：${job.message}。选的是「${m.name}」的文件，选好后会自动核对、启动并加到 WorkBuddy 的模型列表，用户原来的文件不会动。用户说选好了，再用 local_model_progress 看结果。窗口打不开的话，问用户文件在哪个文件夹，用 local_model_setup 的 folder 导入。`
    }
    case 'local_model_progress': {
      const wait = Math.max(0, Math.min(50, Number(args.wait_seconds) || 0))
      let st = await state()
      const first = signature(st)
      for (let t = 0; t < wait; t += 2) {
        if (!st.jobs.some(j => j.status === 'running')) break
        await sleep(2000)
        st = await state()
        if (signature(st) !== first) break
      }
      const l = await link()
      const lines = [`本地模型：${serverLine(st.server, st.models, l)}`, ...jobLines(st.jobs, st.models)]
      if (st.server.running && st.server.ready && l?.registered) lines.push(`可以用了：在 WorkBuddy 输入框右下角的模型选择里，「自定义模型」分组选「${l.name}」。之后的对话就在这台电脑上运行，断网也能用、不花积分。`)
      return lines.join('\n')
    }
    case 'local_model_stop': {
      await daemon.post('model/stop')
      const l = await link()
      if (l?.registered) return `模型已停止，内存已还给电脑，但没能从 WorkBuddy 的模型列表撤下「${l.name}」（models.json 可能被别的程序占用或格式不对）。请在 WorkBuddy 的设置 → 模型里手动删掉它。`
      return '已停止，内存已还给电脑，也已从 WorkBuddy 的模型列表撤下。正在用本地模型的对话请换回别的模型。'
    }
    case 'local_model_cancel': {
      const st = await state()
      const running = st.jobs.filter(j => j.status === 'running' && (!args.model_id || j.target === args.model_id))
      for (const j of running) await daemon.post('job/cancel', { id: j.id })
      return running.length ? `已取消：${running.map(j => j.label).join('、')}` : '没有正在进行的任务'
    }
    case 'local_model_delete':
      await daemon.post('model/delete', { id: args.model_id })
      return `已删除 ${args.model_id}`
    case 'local_model_settings': {
      const patch = {}
      if (args.show_uncensored !== undefined) patch.showUncensored = flag(args.show_uncensored)
      if (args.idle_minutes !== undefined) patch.idleMinutes = Number(args.idle_minutes)
      if (args.thinking !== undefined) patch.thinking = flag(args.thinking)
      if (args.share_bench !== undefined) patch.shareBench = flag(args.share_bench)
      if (args.daily_count !== undefined) patch.checkUpdates = flag(args.daily_count)
      if (args.quark_dir !== undefined) patch.quarkDir = String(args.quark_dir)
      await daemon.post('settings', patch)
      return `已保存：${JSON.stringify(patch)}`
    }
    default:
      throw new Error(`没有这个工具：${name}`)
  }
}

// Tasks whose answer is something to run or look at: a small function, an animation, a drawing.
// What the model wrote is never run inside DSH. It is served as its own page under a Content-Security-Policy that
// sandboxes it (no access to DSH's origin, cookies or storage) and cuts it off from the network, and the page shows
// it in an <iframe>. A probe added to that page looks at what happens and tells the report page by postMessage.

/** Sent with every artifact page: an isolated origin with scripts allowed, nothing loadable from anywhere. */
export const ARTIFACT_CSP = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' blob:; worker-src blob:; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:"

const report = "function lmReport(d){try{parent.postMessage(Object.assign({lmExam:true,task:LM_TASK},d),'*')}catch(e){}}"
const esc = s => String(s).replace(/<\/script/gi, '<\\/script')
const frame = (task, head, body) => `<!doctype html><html><head><meta charset="utf-8"><script>var LM_TASK=${JSON.stringify(task)};${report}</script>${head}</head><body>${body}</body></html>`

/** Pull the code out of a reply: the first fenced block if there is one, else the whole reply. */
export function extractCode(text, start, end) {
  const raw = String(text || '').replace(/<think>[\s\S]*?<\/think>/g, '')
  const fenced = /```[a-zA-Z]*\n([\s\S]*?)```/.exec(raw)
  let body = (fenced ? fenced[1] : raw).trim()
  if (start) {
    const i = body.toLowerCase().indexOf(start)
    const j = end ? body.toLowerCase().lastIndexOf(end) : -1
    if (i < 0) return ''
    body = j > i ? body.slice(i, j + end.length) : body.slice(i)
  }
  return body.slice(0, 60_000)
}

/** The interval-merging function, checked in a Worker (so a loop that never ends is stopped, not the page). */
const CODE_TESTS = [
  [[[1, 3], [2, 6], [8, 10], [15, 18]], [[1, 6], [8, 10], [15, 18]]],
  [[[1, 4], [4, 5]], [[1, 5]]],
  [[], []],
  [[[5, 7], [1, 2], [2, 3]], [[1, 3], [5, 7]]],
  [[[1, 10], [2, 3], [4, 5]], [[1, 10]]],
]
function codePage(task, code) {
  const worker = `${code}\n;onmessage=function(){var t=${JSON.stringify(CODE_TESTS)},p=0,e='';try{for(var i=0;i<t.length;i++){var r=mergeIntervals(JSON.parse(JSON.stringify(t[i][0])));if(JSON.stringify(r)===JSON.stringify(t[i][1]))p++}}catch(x){e=String(x&&x.message||x).slice(0,200)}postMessage({passed:p,total:t.length,error:e})}`
  const run = `var done=false;try{var w=new Worker(URL.createObjectURL(new Blob([${JSON.stringify(worker)}],{type:'text/javascript'})));w.onmessage=function(m){done=true;lmReport(m.data);w.terminate()};w.onerror=function(x){done=true;lmReport({passed:0,total:${CODE_TESTS.length},error:String(x.message||'代码有语法错误').slice(0,200)})};w.postMessage(1);setTimeout(function(){if(!done){w.terminate();lmReport({passed:0,total:${CODE_TESTS.length},error:'运行超过 3 秒，被停止了'})}},3000)}catch(x){lmReport({passed:0,total:${CODE_TESTS.length},error:String(x.message||x).slice(0,200)})}`
  return frame(task, '', `<script>${esc(run)}</script>`)
}

/**
 * Watches an animation for two seconds: errors, whether anything is drawn, whether the picture changes. It clicks
 * the middle once, because the task asks for something to happen on a click.
 */
const WATCH = `var lmErr=[];addEventListener('error',function(e){lmErr.push(String(e.message||'脚本出错').slice(0,160))});
function lmSnap(){var c=document.querySelector('canvas');if(!c||!c.width||!c.height)return null;try{var t=document.createElement('canvas');t.width=t.height=32;var x=t.getContext('2d');x.drawImage(c,0,0,32,32);var d=x.getImageData(0,0,32,32).data,h=0,ink=0;for(var i=0;i<d.length;i+=4){h=(h*31+d[i]+d[i+1]*3+d[i+2]*7+d[i+3])%1000000007;if(d[i+3]>0&&(d[i]+d[i+1]+d[i+2])>24)ink++}return{h:h,ink:ink}}catch(e){return null}}
addEventListener('load',function(){var a,b;setTimeout(function(){a=lmSnap()},500);
setTimeout(function(){var c=document.querySelector('canvas')||document.body;var r=c.getBoundingClientRect();['pointerdown','mousedown','mouseup','click'].forEach(function(n){try{c.dispatchEvent(new MouseEvent(n,{bubbles:true,clientX:r.left+r.width/2,clientY:r.top+r.height/2}))}catch(e){}})},700);
setTimeout(function(){b=lmSnap();var anim=0;try{anim=document.getAnimations().length}catch(e){}
lmReport({errors:lmErr.slice(0,3),hasCanvas:!!document.querySelector('canvas'),hasSvg:!!document.querySelector('svg'),drawn:!!((a&&a.ink>3)||(b&&b.ink>3)),moving:!!((a&&b&&a.h!==b.h)||anim>0)})},2000)});`

function htmlPage(task, html) {
  const probe = `<script>var LM_TASK=${JSON.stringify(task)};${report};${WATCH}</script>`
  // The probe goes first, so it is listening before any of the model's code runs.
  return /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, m => `${m}${probe}`) : `<!doctype html><html><head><meta charset="utf-8">${probe}</head><body>${html}</body></html>`
}

function svgPage(task, svg) {
  const count = `addEventListener('load',function(){var s=document.querySelector('svg');var n=s?s.querySelectorAll('path,circle,ellipse,rect,line,polygon,polyline').length:0;lmReport({hasSvg:!!s,shapes:n})})`
  return frame(task, `<style>html,body{margin:0;height:100%;background:#fff}body{display:flex;align-items:center;justify-content:center}svg{max-width:100%;max-height:100%}</style><script>${count}</script>`, svg)
}

/** The page that runs or shows one artifact. */
export function artifactPage(kind, task, content) {
  if (kind === 'code') return codePage(task, content)
  if (kind === 'svg') return svgPage(task, content)
  return htmlPage(task, content)
}

/** Pass or fail, decided here from what the probe saw (the page only passes the observations along). */
export function judge(kind, seen) {
  const s = seen && typeof seen === 'object' ? seen : {}
  if (kind === 'code') {
    const passed = Number(s.passed) || 0
    const total = Number(s.total) || CODE_TESTS.length
    return { pass: passed === total && total > 0, detail: s.error ? `运行出错：${String(s.error).slice(0, 160)}` : `${passed} / ${total} 组测试通过` }
  }
  if (kind === 'svg') {
    const shapes = Number(s.shapes) || 0
    return { pass: Boolean(s.hasSvg) && shapes >= 5, detail: s.hasSvg ? `画出来了，用了 ${shapes} 个图形` : '没有画出能显示的图' }
  }
  const errors = Array.isArray(s.errors) ? s.errors.map(e => String(e).slice(0, 160)) : []
  if (errors.length) return { pass: false, detail: `运行时报错：${errors[0]}` }
  if (!s.drawn && !s.hasSvg) return { pass: false, detail: '画面是空的' }
  if (!s.moving) return { pass: false, detail: '画面没有动' }
  return { pass: true, detail: '没有报错，画面在动' }
}

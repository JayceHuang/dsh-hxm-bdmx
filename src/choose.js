// The system's own "open file" window, opened by this process because a web page never learns where a file is.
// DSH's directoryPicker is not used: it picks folders, and a window that hides every file looks to a beginner as if the
// download were gone. How the windows are opened follows it (@deepseek-ai/dsh-host-directory-picker-native, 0.3.0-rc.5).
// The scripts are constant text. What varies (title, folder) goes in as arguments or environment variables, never as
// source, so no folder name can turn into code.
import { spawn } from 'node:child_process'

/** Said while the window is open: where to look when it is behind something else. */
export const WHERE = {
  darwin: '选择窗口已经打开，在里面点中下好的文件，再点「选这个文件」。没看到的话，它可能被别的窗口挡住了，看看屏幕下方的程序坞，点最右边新出现的那个图标',
  win32: '选择窗口已经打开，在里面点中下好的文件，再点「打开」。没看到的话，它可能被别的窗口挡住了，点一下屏幕下方任务栏里新出现的那个图标',
  linux: '选择窗口已经打开，在里面点中下好的文件，再点「打开」。没看到的话，它可能被别的窗口挡住了，把别的窗口移开看看',
}

/**
 * Regular activation policy: the window gets an icon in the Dock, so it can be found again. The edit menu is what makes
 * paste work in the panel. macOS puts the window behind the others as soon as another program is in front (seen on macOS
 * 26, 2026-12-31), so the timer keeps lifting it. The timer runs only once the window is up, which its first tick reports (OPEN, see run);
 * after that it ends the window when DSH is gone without having closed it (a crash).
 */
const MAC = `
ObjC.import('AppKit');
ObjC.import('stdlib');
ObjC.bindFunction('getppid', ['int', []]);
function run(argv) {
  var app = $.NSApplication.sharedApplication;
  app.setActivationPolicy($.NSApplicationActivationPolicyRegular);
  var menu = $.NSMenu.alloc.init, item = $.NSMenuItem.alloc.init, edit = $.NSMenu.alloc.initWithTitle('Edit');
  menu.addItem($.NSMenuItem.alloc.init);
  item.submenu = edit;
  menu.addItem(item);
  [['Cut', 'cut:', 'x'], ['Copy', 'copy:', 'c'], ['Paste', 'paste:', 'v'], ['Select All', 'selectAll:', 'a']].forEach(function (e) {
    edit.addItemWithTitleActionKeyEquivalent(e[0], e[1], e[2]);
  });
  app.mainMenu = menu;
  var panel = $.NSOpenPanel.openPanel;
  panel.canChooseFiles = true;
  panel.canChooseDirectories = false;
  panel.allowsMultipleSelection = false;
  panel.allowedFileTypes = $(['gguf']);
  panel.message = argv[0];
  panel.prompt = argv[1];
  panel.directoryURL = $.NSURL.fileURLWithPath(argv[2]);
  var parent = $.getppid(), told = false;
  var timer = $.NSTimer.timerWithTimeIntervalRepeatsBlock(0.5, true, function () {
    if (!told) $.NSFileHandle.fileHandleWithStandardOutput.writeData($('OPEN\\n').dataUsingEncoding($.NSUTF8StringEncoding));
    told = true;
    if (panel.level < $.NSModalPanelWindowLevel) panel.level = $.NSModalPanelWindowLevel;
    if ($.getppid() !== parent) $.exit(0);
  });
  $.NSRunLoop.currentRunLoop.addTimerForMode(timer, $.NSModalPanelRunLoopMode);
  $.NSOperationQueue.mainQueue.addOperationWithBlock(function () { app.activateIgnoringOtherApps(true); });
  if (panel.runModal !== $.NSModalResponseOK || panel.URLs.count < 1) return '';
  return ObjC.unwrap(panel.URLs.objectAtIndex(0).path);
}`

/**
 * Windows PowerShell 5.1, part of every Windows. The window needs an STA thread. An invisible topmost form owns it: that
 * keeps it above the browser and gives it a button in the taskbar. ShowWindow is called once more because the first call
 * in a process started hidden (windowsHide) is ignored. Windows only lets a program that has just had input come to the
 * front, hence the Alt press. Sharp on a scaled screen when the DPI calls work; without them it is only blurry. The
 * answer is sent as Base64, so the console's code page cannot damage a Chinese path.
 */
const WINDOWS = `
$ErrorActionPreference = 'Stop'
$u = $null
try { $u = Add-Type -PassThru -Namespace LocalModel -Name User32 -MemberDefinition '
[DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr c);
[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
[DllImport("user32.dll")] public static extern void keybd_event(byte k, byte s, uint f, UIntPtr e);' } catch {}
if ($u) { try { if ($u::SetThreadDpiAwarenessContext([IntPtr](-4)) -eq [IntPtr]::Zero) { throw 'old' } } catch { try { [void]$u::SetProcessDPIAware() } catch {} } }
Add-Type -AssemblyName System.Windows.Forms
[Windows.Forms.Application]::EnableVisualStyles()
$f = New-Object Windows.Forms.Form
$f.Text = $env:LOCAL_MODEL_PICK_TITLE
$f.FormBorderStyle = 'None'
$f.StartPosition = 'CenterScreen'
$f.Width = 1
$f.Height = 1
$f.Opacity = 0
$f.TopMost = $true
$f.Show()
if ($u) { try {
  [void]$u::ShowWindow($f.Handle, 5)
  $u::keybd_event(18, 0, 0, [UIntPtr]::Zero)
  $u::keybd_event(18, 0, 2, [UIntPtr]::Zero)
  [void]$u::SetForegroundWindow($f.Handle)
} catch {} }
$f.Activate()
$parent = $null
try { $parent = [Diagnostics.Process]::GetProcessById([int]$env:LOCAL_MODEL_PICK_PARENT) } catch {}
$script:told = $false
$timer = New-Object Windows.Forms.Timer
$timer.Interval = 500
$timer.add_Tick({
  if (-not $script:told) { $script:told = $true; [Console]::Out.WriteLine('OPEN') }
  if ($parent -and $parent.HasExited) { [Environment]::Exit(0) }
})
$timer.Start()
$d = New-Object Windows.Forms.OpenFileDialog
$d.Title = $env:LOCAL_MODEL_PICK_TITLE
$d.InitialDirectory = $env:LOCAL_MODEL_PICK_DIR
$d.Filter = $env:LOCAL_MODEL_PICK_FILTER
if ($d.ShowDialog($f) -eq [Windows.Forms.DialogResult]::OK) { [Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($d.FileName))) }
`

/**
 * Run a command until it ends or the signal kills it. Resolves { code, stdout, missing }; rejects only when aborted.
 * openMs: how long it may take until it says OPEN on a line of its own. One that hangs before its window is up (a
 * security program holding PowerShell back) would otherwise be waited for forever, with nothing on the screen.
 */
function run(cmd, args, { env, signal, openMs = 0 }) {
  return new Promise((resolve, reject) => {
    const out = []
    let child
    try {
      child = spawn(cmd, args, { env: { ...process.env, ...env }, signal, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    } catch {
      return resolve({ code: -1, stdout: '' }) // refused by the system (EPERM): thrown here, not reported as an event
    }
    const text = () => Buffer.concat(out).toString('utf8')
    const opened = () => /^OPEN\r?\n/.test(text())
    const timer = openMs && setTimeout(() => {
      if (opened()) return
      child.kill()
      child.stdout.destroy()
      resolve({ code: -1, stdout: '' }) // not at 'close': a process it started may hold the pipe on for as long as it likes
    }, openMs)
    child.stdout.on('data', d => out.push(d))
    child.on('error', (err) => { clearTimeout(timer); return signal.aborted ? reject(new Error('已取消')) : resolve({ code: -1, stdout: '', missing: err.code === 'ENOENT' }) })
    child.on('close', (code) => { clearTimeout(timer); resolve({ code: code ?? -1, stdout: text().replace(/^OPEN\r?\n/, '') }) })
  })
}

/**
 * Let the user pick one .gguf file, starting in `dir`. Answers its path, or null when the window was closed. Throws when
 * this computer cannot show such a window (the error carries noWindow): the page then opens the box to type the folder in.
 * @param {{title:string, dir:string, signal:AbortSignal, platform?:string, env?:NodeJS.ProcessEnv, openMs?:number, exec?:typeof run}} o
 */
export async function chooseFile({ title, dir, signal, platform = process.platform, env = process.env, openMs = 40_000, exec = run }) {
  const none = () => Object.assign(new Error('这台电脑打不开系统的选择窗口。请改成填文件所在的文件夹'), { noWindow: true })
  let r
  let path
  if (platform === 'darwin') {
    r = await exec('osascript', ['-l', 'JavaScript', '-e', MAC, title, '选这个文件', dir], { signal, openMs })
    path = r.stdout.replace(/\n$/, '')
  } else if (platform === 'win32') {
    r = await exec('powershell', ['-NoProfile', '-STA', '-Command', WINDOWS], { signal, openMs, env: {
      PSModulePath: undefined, // inherited from PowerShell 7 it keeps 5.1 from finding its own commands
      LOCAL_MODEL_PICK_TITLE: title, LOCAL_MODEL_PICK_DIR: dir, LOCAL_MODEL_PICK_FILTER: '模型文件 (*.gguf)|*.gguf', LOCAL_MODEL_PICK_PARENT: String(process.pid),
    } })
    path = Buffer.from(r.stdout.trim(), 'base64').toString('utf8')
    if (path && !/^([a-z]:|\\)\\/i.test(path)) throw none() // something else was printed
  } else {
    // Without a screen zenity ends with 1, which is also its answer for "closed by the user".
    if (!env.DISPLAY && !env.WAYLAND_DISPLAY) throw none()
    r = await exec('zenity', ['--file-selection', `--title=${title}`, `--filename=${dir.replace(/\/*$/, '/')}`, '--file-filter=GGUF | *.gguf *.GGUF'], { signal })
    if (r.missing) r = await exec('kdialog', ['--title', title, '--getopenfilename', dir, '*.gguf *.GGUF|GGUF'], { signal })
    path = r.stdout.replace(/\n$/, '')
    if (r.code === 1) return null
  }
  if (signal.aborted) throw new Error('已取消')
  if (r.code !== 0) throw none()
  return path || null
}

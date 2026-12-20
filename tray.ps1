# 画布台 · 托盘启动器（无控制台窗口，多项目）
# 由「启动画布台.vbs」静默调用；也可右键「使用 PowerShell 运行」调试。

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$ErrorActionPreference = 'Stop'
$script:root = Split-Path -Parent $MyInvocation.MyCommand.Path
$script:logDir = Join-Path $script:root 'data'
$script:serverLog = Join-Path $script:logDir 'server.log'
$script:trayLog = Join-Path $script:logDir 'tray.log'
$script:proc = $null
$script:quitting = $false

New-Item -ItemType Directory -Force -Path $script:logDir | Out-Null

function Write-TrayLog([string]$msg) {
  try {
    Add-Content -LiteralPath $script:trayLog -Encoding UTF8 -Value ("[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $msg)
  } catch { }
}

# ---------- 读取项目列表（projects.json；没有就单项目 8787） ----------
function Read-Projects {
  $list = @()
  $cfg = Join-Path $script:root 'projects.json'
  if (Test-Path -LiteralPath $cfg) {
    try {
      $raw = Get-Content -LiteralPath $cfg -Raw -Encoding UTF8 | ConvertFrom-Json
      foreach ($p in $raw.projects) {
        if ($p -and $p.port) {
          $dataDir = [string]$p.data
          if (-not $dataDir) { $dataDir = Join-Path $script:root 'data' }
          elseif (-not [System.IO.Path]::IsPathRooted($dataDir)) { $dataDir = Join-Path $script:root $dataDir }
          $list += [pscustomobject]@{
            id = [string]$p.id; name = [string]$p.name; port = [int]$p.port;
            prefix = [string]$p.prefix; data = $dataDir
          }
        }
      }
    } catch {
      Write-TrayLog "读取 projects.json 失败: $($_.Exception.Message)"
    }
  }
  if ($list.Count -eq 0) {
    $port = if ($env:CANVAS_PORT) { [int]$env:CANVAS_PORT } else { 8787 }
    $list = @([pscustomobject]@{ id = 'default'; name = '画布台'; port = $port; prefix = 'A'; data = (Join-Path $script:root 'data') })
  }
  return $list
}

$script:projects = Read-Projects
$script:port = $script:projects[0].port
$script:url = "http://127.0.0.1:$($script:port)"

function Test-Url([string]$u) {
  try {
    $r = Invoke-WebRequest -Uri "$u/api/pending" -UseBasicParsing -TimeoutSec 1
    return ($r.StatusCode -eq 200)
  } catch { return $false }
}

function Test-Server {
  return (Test-Url $script:url)
}

function Get-NodeExe {
  $c = Get-Command node -ErrorAction SilentlyContinue
  if ($c -and $c.Source) { return $c.Source }
  return 'node.exe'
}

function Start-MyServer {
  if (Test-Server) { return $null }
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = Get-NodeExe
  $psi.Arguments = '"' + (Join-Path $script:root 'server.mjs') + '"'
  $psi.WorkingDirectory = $script:root
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.EnvironmentVariables['CANVAS_PORT'] = "$($script:port)"
  $psi.EnvironmentVariables['CANVAS_LOG'] = $script:serverLog

  $p = New-Object System.Diagnostics.Process
  $p.StartInfo = $psi
  [void]$p.Start()
  Write-TrayLog "server started pid=$($p.Id) projects=$($script:projects.Count)"

  for ($i = 0; $i -lt 50; $i++) {
    Start-Sleep -Milliseconds 150
    $up = 0
    foreach ($proj in $script:projects) {
      if (Test-Url "http://127.0.0.1:$($proj.port)") { $up++ }
    }
    if ($up -ge $script:projects.Count) { break }
  }
  return $p
}

function Stop-MyServer {
  try { Invoke-WebRequest -Uri "$($script:url)/api/exit" -Method POST -UseBasicParsing -TimeoutSec 2 | Out-Null } catch { }
  Start-Sleep -Milliseconds 700
  if ($script:proc -and -not $script:proc.HasExited) {
    try { [void]$script:proc.WaitForExit(1500) } catch { }
  }
  if ($script:proc -and -not $script:proc.HasExited) {
    try { $script:proc.Kill() } catch { }
  }
  $script:proc = $null
  Write-TrayLog 'server stopped'
}

function Restart-MyServer {
  Stop-MyServer
  Start-Sleep -Milliseconds 300
  $script:proc = Start-MyServer
  Write-TrayLog 'server restarted'
}

# ---------- 单实例 ----------
$script:mutex = New-Object System.Threading.Mutex($false, 'Local\CanvasTraySingleton')
$isFirst = $false
try { $isFirst = $script:mutex.WaitOne(0) } catch { $isFirst = $true }
if (-not $isFirst) {
  Write-TrayLog '另一实例已在运行，直接开浏览器'
  Start-Process $script:url
  exit 0
}

# ---------- 起服务 ----------
try {
  $script:proc = Start-MyServer
} catch {
  Write-TrayLog "启动失败: $($_.Exception.Message)"
  [System.Windows.Forms.MessageBox]::Show("画布台启动失败：`n$($_.Exception.Message)`n`n详情见 data\tray.log", '画布台', 'OK', 'Error') | Out-Null
  exit 1
}

if (-not (Test-Server)) {
  Write-TrayLog '服务没有响应'
  $msg = "画布台服务没有起来。`n`n多半是端口 $($script:port) 被占用，或 Node 不在 PATH 里。`n日志：$($script:serverLog)"
  [System.Windows.Forms.MessageBox]::Show($msg, '画布台', 'OK', 'Error') | Out-Null
  exit 1
}

# ---------- 图标 ----------
function New-CanvasIcon {
  $bmp = New-Object System.Drawing.Bitmap 16, 16
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.Clear([System.Drawing.Color]::Transparent)
  $b1 = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 176, 106, 59))
  $b2 = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 250, 244, 236))
  $g.FillEllipse($b1, 0, 0, 15, 15)
  $g.FillEllipse($b2, 5, 5, 6, 6)
  $g.Dispose()
  return [System.Drawing.Icon]::FromHandle($bmp.GetHicon())
}

$script:notify = New-Object System.Windows.Forms.NotifyIcon
$script:notify.Icon = New-CanvasIcon
if ($script:projects.Count -gt 1) {
  $script:notify.Text = "画布台 · $($script:projects.Count) 个项目"
} else {
  $script:notify.Text = "画布台 · $($script:projects[0].name)"
}
$script:notify.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip

# 每个项目一个打开入口
foreach ($proj in $script:projects) {
  $label = if ($script:projects.Count -gt 1) { "打开 $($proj.name)  :$($proj.port)" } else { '打开画布台' }
  $mi = $menu.Items.Add($label)
  $projUrl = "http://127.0.0.1:$($proj.port)"
  $mi.add_Click({
    if (-not (Test-Server)) { $script:proc = Start-MyServer }
    Start-Process $projUrl
  }.GetNewClosure())
}

# 数据目录子菜单
if ($script:projects.Count -gt 1) {
  $miFolder = New-Object System.Windows.Forms.ToolStripMenuItem
  $miFolder.Text = '打开数据目录'
  foreach ($proj in $script:projects) {
    $sub = $miFolder.DropDownItems.Add($proj.name)
    $dataDir = $proj.data
    $sub.add_Click({ Start-Process $dataDir }.GetNewClosure())
  }
  [void]$menu.Items.Add($miFolder)
} else {
  $miFolder = $menu.Items.Add('打开数据文件夹')
  $dataDir = $script:projects[0].data
  $miFolder.add_Click({ Start-Process $dataDir }.GetNewClosure())
}

$miRestart = $menu.Items.Add('重启服务')
[void]$menu.Items.Add('-')
$miQuit = $menu.Items.Add('退出')

$script:notify.ContextMenuStrip = $menu
if ($script:projects.Count -gt 1) {
  $script:notify.ShowBalloonTip(3000, '画布台', "已在托盘运行 · $($script:projects.Count) 个项目。右键图标 → 退出。", 'Info')
} else {
  $script:notify.ShowBalloonTip(3000, '画布台', "已在托盘运行 · 端口 $($script:port)。右键图标 → 退出。", 'Info')
}

$script:notify.add_DoubleClick({
  if (-not (Test-Server)) { $script:proc = Start-MyServer }
  Start-Process $script:url
})

$miRestart.add_Click({
  Restart-MyServer
  $script:notify.ShowBalloonTip(1500, '画布台', '服务已重启', 'Info')
})

$miQuit.add_Click({
  $script:quitting = $true
  Stop-MyServer
  $script:notify.Visible = $false
  $script:notify.Dispose()
  [System.Windows.Forms.Application]::Exit()
})

# ---------- 状态轮询 ----------
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 5000
$timer.add_Tick({
  if ($script:quitting) { return }
  if ($script:proc -and $script:proc.HasExited) {
    $script:notify.Text = '画布台 · 已停止（双击重启）'
    return
  }
  $totalA = 0; $totalP = 0; $up = 0
  foreach ($proj in $script:projects) {
    try {
      $r = Invoke-WebRequest -Uri "http://127.0.0.1:$($proj.port)/api/pending" -UseBasicParsing -TimeoutSec 1
      $j = $r.Content | ConvertFrom-Json
      $totalA += [int]$j.stats.assets
      $totalP += [int]$j.stats.pending
      $up++
    } catch { }
  }
  if ($up -eq 0) {
    $script:notify.Text = '画布台 · 无响应'
  } elseif ($script:projects.Count -gt 1) {
    $script:notify.Text = "画布台 · $up/$($script:projects.Count) 项目 · $totalA 项 · $totalP 待处理"
  } else {
    $script:notify.Text = "画布台 · $totalA 项 · $totalP 待处理"
  }
})
$timer.Start()

# ---------- 隐藏窗口作为消息泵 ----------
$form = New-Object System.Windows.Forms.Form
$form.ShowInTaskbar = $false
$form.WindowState = 'Minimized'
$form.FormBorderStyle = 'None'
$form.Opacity = 0
$form.Width = 1
$form.Height = 1

try {
  [System.Windows.Forms.Application]::Run($form)
} finally {
  Write-TrayLog 'tray exit'
  if ($script:proc -and -not $script:proc.HasExited) { try { $script:proc.Kill() } catch { } }
  try { $script:mutex.ReleaseMutex() } catch { }
}

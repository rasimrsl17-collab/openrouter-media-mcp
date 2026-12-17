# Render one map video project (default: aral): Kokoro voice -> long video scenes -> Shorts -> final mp4s.
# Example: powershell -ExecutionPolicy Bypass -File make.ps1 -TtsPython C:\velorafy-render\<venv>\Scripts\python.exe
param(
  [string]$Project = "aral",
  [Parameter(Mandatory=$true)][string]$TtsPython,   # python.exe of a venv with `kokoro` (+ CUDA torch if available)
  [string]$Voice = "bm_george",
  [string]$Speed = "0.95",
  [string]$Suffix = "v1",
  [int]$Jobs = 4
)
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot
$Py   = (Resolve-Path .\.venv\Scripts\python.exe).Path
$Code = (Resolve-Path ".\$Project\code").Path
$Work = Join-Path $PSScriptRoot "work\$Project"
$Audio = "$Work\audio"; $Scenes = "$Work\scenes"; $Shorts = "$Work\shorts"; $Out = Join-Path $PSScriptRoot "out\$Project"
New-Item -ItemType Directory -Force -Path $Audio,$Scenes,$Shorts,$Out,"$Work\logs" | Out-Null
$env:MAPVID_CACHE = Join-Path $PSScriptRoot "cache"
$env:PYTHONUTF8 = "1"

Write-Host "1/4 voice ($Voice)"
& $TtsPython -I "$Code\tts_kokoro.py" $Audio torch $Voice $Speed
if ($LASTEXITCODE) { throw "voice failed" }

Write-Host "2/4 long video scenes ($Jobs at a time)"
$segs = & $Py -I -c "import sys; sys.path.insert(0, r'$Code'); from script_data import SEGMENTS; print(' '.join(k for k,_,_ in SEGMENTS))"
$segs = $segs.Trim().Split(" ")
# first scene alone so the map cache is built once
& $Py -I "$Code\long.py" $Audio $Scenes $segs[0]
if ($LASTEXITCODE) { throw "scene $($segs[0]) failed" }
$rest = $segs[1..($segs.Length-1)]
$groups = @{}; for ($i=0; $i -lt $rest.Length; $i++) { $groups[$i % $Jobs] += @($rest[$i]) }
$procs = foreach ($g in $groups.Keys) {
  Start-Process -FilePath $Py -ArgumentList (@("-I", "`"$Code\long.py`"", "`"$Audio`"", "`"$Scenes`"") + $groups[$g]) `
    -NoNewWindow -PassThru -RedirectStandardOutput "$Work\logs\long$g.log" -RedirectStandardError "$Work\logs\long$g.err"
}
$procs | Wait-Process
foreach ($p in $procs) { if ($p.ExitCode) { throw "a scene group failed, see $Work\logs" } }

Write-Host "3/4 shorts"
& $Py -I "$Code\shorts.py" $Audio $Shorts
if ($LASTEXITCODE) { throw "shorts failed" }

Write-Host "4/4 assemble"
$env:SUFFIX = $Suffix
& $Py -I "$Code\assemble.py" $Audio $Scenes $Shorts $Out
if ($LASTEXITCODE) { throw "assemble failed" }
Write-Host "Done: $Out"

# One-time setup of the Velorafy cartoon render worker on Windows 10/11 (run in PowerShell from this folder).
# Installs (winget): Node.js 22 LTS, Git, Python 3.12, FFmpeg. Then npm packages, a Python venv with the free voice,
# and the worker's job token: with -SetupCode it is fetched once from the server's one-time setup link and written
# straight into worker\config.json (never printed); without it a token is made here and only its SHA-256 is printed.
param([string]$SetupCode = "", [string]$SetupCodeFile = "", [string]$Server = "https://velorafy.com/remotion")
$ErrorActionPreference = "Stop"
if (-not $SetupCode -and $SetupCodeFile -and (Test-Path $SetupCodeFile)) { $SetupCode = (Get-Content $SetupCodeFile -Raw).Trim() }
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $here

function Need($id, $cmd) {
  if (-not (Get-Command $cmd -ErrorAction SilentlyContinue)) {
    Write-Host "installing $id ..."
    winget install --id $id -e --accept-package-agreements --accept-source-agreements --silent
  } else { Write-Host "$cmd found" }
}
Need "OpenJS.NodeJS.22" "node"
Need "Git.Git" "git"
Need "Python.Python.3.12" "py"
Need "Gyan.FFmpeg" "ffmpeg"
# pick up PATH changes from the installs
$env:Path = [System.Environment]::GetEnvironmentVariable("Path","Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path","User")

Write-Host "npm packages (Remotion, three.js) ..."
npm ci --no-audit --no-fund

Write-Host "Python venv + voice ..."
if (-not (Test-Path "worker\.venv")) { py -3.12 -m venv worker\.venv }
& worker\.venv\Scripts\python.exe -m pip install --upgrade pip
& worker\.venv\Scripts\python.exe -m pip install torch --index-url https://download.pytorch.org/whl/cpu
& worker\.venv\Scripts\python.exe -m pip install -r worker\requirements.txt
& worker\.venv\Scripts\python.exe -m spacy download en_core_web_sm

if ($SetupCode -and -not (Test-Path "worker\config.json")) {
  $token = (Invoke-RestMethod -Method Post -Uri "$Server/cartoon/worker/setup/$SetupCode/token").ToString().Trim()
  if ($token -notmatch '^[0-9a-f]{64}$') { throw "no token from the setup link" }
  $cfg = Get-Content worker\config.example.json -Raw | ConvertFrom-Json
  $cfg.token = $token; $cfg.server = $Server
  $cfg | ConvertTo-Json | Set-Content worker\config.json -Encoding utf8
  Remove-Variable token
  if ($SetupCodeFile -and (Test-Path $SetupCodeFile)) { Remove-Item $SetupCodeFile -Force }
  Write-Host "Worker token saved in worker\config.json (the setup link is now used up)."
} elseif (-not (Test-Path "worker\config.json")) {
  $bytes = New-Object byte[] 32; [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $token = -join ($bytes | ForEach-Object { $_.ToString("x2") })
  $cfg = Get-Content worker\config.example.json -Raw | ConvertFrom-Json
  $cfg.token = $token
  $cfg | ConvertTo-Json | Set-Content worker\config.json -Encoding utf8
  $sha = [System.BitConverter]::ToString([System.Security.Cryptography.SHA256]::Create().ComputeHash([System.Text.Encoding]::ASCII.GetBytes($token))).Replace("-","").ToLower()
  Set-Content worker\token.sha256.txt $sha
  Write-Host "Worker token made. Give the server this SHA-256 (not the token): $sha"
}
Write-Host "Done. First test:  node worker\worker.mjs --local worker\test-spec.json"
Write-Host "Then run the worker:  node worker\worker.mjs"

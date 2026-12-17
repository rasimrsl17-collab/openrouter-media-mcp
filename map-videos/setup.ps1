# One-time setup of the map video toolkit. Run from this folder:  powershell -ExecutionPolicy Bypass -File setup.ps1
# Makes its own venv (.venv) so the Velorafy render worker's venv is not touched.
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot
if (-not (Test-Path .venv)) { py -3.12 -m venv .venv }
.\.venv\Scripts\python.exe -m pip install --upgrade pip
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe fetch_data.py
ffmpeg -version | Select-Object -First 1
Write-Host "Setup done. Voice uses the Python given as -TtsPython in make.ps1 (a venv that has the kokoro package)."

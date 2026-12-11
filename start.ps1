# Starts the 5G Valida server (Rust) and the ngrok tunnel that GitHub Pages talks to.
# Server config: server\data\config.json (created on first run; HTTP on 127.0.0.1:3000 for ngrok).
# First admin password: server\data\initial-admin.txt (change it at first login, then delete the file).
$root = $PSScriptRoot
$dom = 'immune-early-albacore.ngrok-free.app'
$exe = "$root\server\target\release\valida-server.exe"
if (-not (Test-Path $exe)) { Push-Location "$root\server"; cargo build --release; Pop-Location }
if (-not (Get-NetTCPConnection -LocalPort 3000 -State Listen -ErrorAction SilentlyContinue)) {
  Start-Process $exe -ArgumentList '--data', "$root\server\data" -WorkingDirectory "$root\server" -WindowStyle Hidden `
    -RedirectStandardOutput "$root\server\data\server.log" -RedirectStandardError "$root\server\data\server.err.log"
  Start-Sleep 2
}
if (-not (Get-Process ngrok -ErrorAction SilentlyContinue)) { ngrok http 3000 --url $dom }

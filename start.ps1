# Starts backend + ngrok tunnel on the static domain set in backend\.env (NGROK_DOMAIN)
$root = $PSScriptRoot
$dom = (Select-String "$root\backend\.env" -Pattern '^NGROK_DOMAIN=(.+)$').Matches.Groups[1].Value.Trim()
if (-not $dom) { Write-Host "Set NGROK_DOMAIN in backend\.env"; exit 1 }
Start-Process node -ArgumentList 'server.js' -WorkingDirectory "$root\backend" -WindowStyle Minimized
Start-Sleep 2
ngrok http 3000 --url $dom

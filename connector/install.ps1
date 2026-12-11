<#
.SYNOPSIS
  Installs (or updates) the PWIS Windows connector for the current user. No admin rights needed.

.DESCRIPTION
  - Copies the agent to %LOCALAPPDATA%\PWIS\agent
  - Downloads whisper.cpp (whisper-bin-x64.zip from the newest release that has it) and a ggml model, unless -SkipWhisper
  - Saves this profile's device token to %LOCALAPPDATA%\PWIS\<profile>.token, readable by you only
  - Writes or updates %LOCALAPPDATA%\PWIS\agent.json (work and personal are separate links)
  - Checks the link (one heartbeat), then starts the agent hidden and at every sign-in
    (a shortcut in your Startup folder; no scheduled task, no service, no open port)

  Get the token first: https://<host>/mcp/approvals -> Windows connector -> Add a device.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File install.ps1 -Profile work -Url https://pwis-work-dan.centralindia.cloudapp.azure.com

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File install.ps1 -Uninstall
#>
[CmdletBinding()]
param(
  [Alias('Profile')] [ValidateSet('work', 'personal')] [string] $LinkProfile = 'work',
  [string] $Url = '',
  [string] $Token = '',
  [string] $VaultRoot = 'E:\Vault\MyVault',
  [ValidateSet('tiny', 'base', 'small', 'base.en', 'small.en', 'medium')] [string] $Model = 'base',
  [string[]] $Write = @(),
  [switch] $SkipWhisper,
  [switch] $NoStart,
  [switch] $Uninstall
)

$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$ProgressPreference = 'SilentlyContinue'

$Home_ = Join-Path $env:LOCALAPPDATA 'PWIS'
$AgentDir = Join-Path $Home_ 'agent'
$WhisperDir = Join-Path $Home_ 'whisper'
$ConfigFile = Join-Path $Home_ 'agent.json'
$Launcher = Join-Path $Home_ 'start-agent.vbs'
$Shortcut = Join-Path ([Environment]::GetFolderPath('Startup')) 'PWIS agent.lnk'

function Say($m) { Write-Host "[pwis] $m" }

function Stop-Agent {
  Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
    Where-Object { $_.CommandLine -and $_.CommandLine -like "*$AgentDir*agent.mjs*" } |
    ForEach-Object { Say "stopping running agent (pid $($_.ProcessId))"; Stop-Process -Id $_.ProcessId -Force }
}

if ($Uninstall) {
  Stop-Agent
  if (Test-Path $Shortcut) { Remove-Item $Shortcut -Force }
  Say "Stopped and removed from sign-in. Files, tokens and logs stay in $Home_ (delete the folder to remove them)."
  Say 'Also remove the device on the approvals page so its token stops working.'
  exit 0
}

# ---------------------------------------------------------------- Node.js
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) { throw 'Node.js 22 or newer is needed. Install it with: winget install OpenJS.NodeJS.LTS   then open a new PowerShell and run this again.' }
$nodeVersion = (& node -v).Trim().TrimStart('v')
if ([int]($nodeVersion.Split('.')[0]) -lt 22) { throw "Node.js $nodeVersion is too old; 22 or newer is needed (winget upgrade OpenJS.NodeJS.LTS)." }
Say "Node.js $nodeVersion at $($node.Source)"

if (-not (Test-Path $VaultRoot)) { throw "Vault folder $VaultRoot not found. Pass -VaultRoot <folder that holds 01-Daily, 08-AI ...>." }

# ---------------------------------------------------------------- agent files
New-Item -ItemType Directory -Force -Path $Home_, $AgentDir | Out-Null
$src = $PSScriptRoot
foreach ($f in @('agent.mjs', 'package.json')) { Copy-Item (Join-Path $src $f) $AgentDir -Force }
New-Item -ItemType Directory -Force -Path (Join-Path $AgentDir 'lib') | Out-Null
Copy-Item (Join-Path $src 'lib\*.js') (Join-Path $AgentDir 'lib') -Force
Say "agent copied to $AgentDir"

# ---------------------------------------------------------------- whisper.cpp
$whisperExe = ''
$modelFile = ''
if (-not $SkipWhisper) {
  New-Item -ItemType Directory -Force -Path $WhisperDir | Out-Null
  $whisperExe = Get-ChildItem $WhisperDir -Recurse -Filter 'whisper-cli.exe' -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty FullName
  if (-not $whisperExe) {
    Say 'downloading whisper.cpp (newest release that ships whisper-bin-x64.zip)'
    # Some recent releases ship no binaries, so "latest" alone is not enough.
    $releases = Invoke-RestMethod -UseBasicParsing -Headers @{ 'User-Agent' = 'pwis-installer' } 'https://api.github.com/repos/ggml-org/whisper.cpp/releases?per_page=30'
    $rel = $null; $asset = $null
    foreach ($r in $releases) {
      if ($r.draft -or $r.prerelease) { continue }
      $a = $r.assets | Where-Object { $_.name -eq 'whisper-bin-x64.zip' } | Select-Object -First 1
      if ($a) { $rel = $r; $asset = $a; break }
    }
    if (-not $asset) { throw "No recent whisper.cpp release has whisper-bin-x64.zip. Download a Windows build by hand into $WhisperDir and run again." }
    $zip = Join-Path $env:TEMP 'pwis-whisper-bin-x64.zip'
    Invoke-WebRequest -UseBasicParsing $asset.browser_download_url -OutFile $zip
    Expand-Archive $zip -DestinationPath $WhisperDir -Force
    Remove-Item $zip -Force
    $whisperExe = Get-ChildItem $WhisperDir -Recurse -Filter 'whisper-cli.exe' | Select-Object -First 1 -ExpandProperty FullName
    if (-not $whisperExe) { throw 'whisper-cli.exe not found in the download.' }
    Say "whisper.cpp $($rel.tag_name) installed"
  }
  $modelFile = Join-Path $WhisperDir "ggml-$Model.bin"
  if (-not (Test-Path $modelFile)) {
    Say "downloading model ggml-$Model.bin (base is ~150 MB, small ~480 MB)"
    Invoke-WebRequest -UseBasicParsing "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-$Model.bin" -OutFile "$modelFile.part"
    Move-Item "$modelFile.part" $modelFile -Force
  }
  Say "whisper: $whisperExe + $(Split-Path $modelFile -Leaf)"
}

# ---------------------------------------------------------------- token
$tokenFile = Join-Path $Home_ "$LinkProfile.token"
if (-not $Token -and -not (Test-Path $tokenFile)) {
  $sec = Read-Host -AsSecureString "Paste the $LinkProfile device token from the approvals page"
  $Token = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec))
}
if ($Token) {
  $Token = $Token.Trim()
  if (-not $Token.StartsWith("pwisd_$($LinkProfile)_")) { throw "That is not a $LinkProfile device token (it should start with pwisd_$($LinkProfile)_)." }
  Set-Content -Path $tokenFile -Value $Token -NoNewline -Encoding ascii
  # Only this user (and SYSTEM) can read the token.
  & icacls $tokenFile /inheritance:r /grant:r "$($env:USERNAME):(R,W)" "SYSTEM:(F)" | Out-Null
  Say "token saved to $tokenFile (readable by $($env:USERNAME) only)"
}

# ---------------------------------------------------------------- agent.json
if (Test-Path $ConfigFile) { $cfg = Get-Content $ConfigFile -Raw | ConvertFrom-Json } else { $cfg = [pscustomobject]@{ vaultRoot = $VaultRoot; whisper = $null; links = @() } }
$cfg | Add-Member -NotePropertyName vaultRoot -NotePropertyValue $VaultRoot -Force
if ($whisperExe) {
  $ff = Get-Command ffmpeg -ErrorAction SilentlyContinue
  $cfg | Add-Member -Force -NotePropertyName whisper -NotePropertyValue ([pscustomobject]@{ exe = $whisperExe; model = $modelFile; language = 'auto'; threads = [Math]::Max(2, [Math]::Min(8, [Environment]::ProcessorCount - 2)); ffmpeg = $(if ($ff) { $ff.Source } else { '' }) })
}
$existing = @($cfg.links | Where-Object { $_.profile -eq $LinkProfile }) | Select-Object -First 1
if (-not $Url -and $existing) { $Url = $existing.url }
if (-not $Url) { throw "Pass -Url https://<the $LinkProfile host>" }
if (-not $Write.Count) { $Write = $(if ($existing) { @($existing.write) } elseif ($LinkProfile -eq 'work') { @('08-AI') } else { @('Personal') }) }
$voiceDir = Join-Path $env:USERPROFILE ("PWIS\Voice\" + $(if ($LinkProfile -eq 'work') { 'Work' } else { 'Personal' }))
New-Item -ItemType Directory -Force -Path $voiceDir | Out-Null
$link = [pscustomobject]@{
  profile = $LinkProfile; url = $Url.TrimEnd('/'); tokenFile = "$LinkProfile.token"
  read = $(if ($existing) { @($existing.read) } elseif ($LinkProfile -eq 'work') { @('*') } else { @('Personal') })
  write = @($Write); voiceDir = $voiceDir
}
$cfg | Add-Member -Force -NotePropertyName links -NotePropertyValue @(@($cfg.links | Where-Object { $_ -and $_.profile -ne $LinkProfile }) + $link)
$cfg | ConvertTo-Json -Depth 5 | Set-Content -Path $ConfigFile -Encoding utf8
Say "config: $ConfigFile ($LinkProfile -> $($link.url); writes allowed in: $($link.write -join ', '))"

# ---------------------------------------------------------------- check
Stop-Agent
& node (Join-Path $AgentDir 'agent.mjs') --check
if ($LASTEXITCODE -ne 0) { throw 'The check failed (see above). Nothing was started.' }

# ---------------------------------------------------------------- start at sign-in, hidden
$nodePath = $node.Source
$vbs = @"
' Starts the PWIS agent without a window. Made by install.ps1.
CreateObject("WScript.Shell").Run """$nodePath"" ""$AgentDir\agent.mjs""", 0, False
"@
Set-Content -Path $Launcher -Value $vbs -Encoding ascii
$ws = New-Object -ComObject WScript.Shell
$lnk = $ws.CreateShortcut($Shortcut)
$lnk.TargetPath = Join-Path $env:WINDIR 'System32\wscript.exe'
$lnk.Arguments = "`"$Launcher`""
$lnk.WorkingDirectory = $Home_
$lnk.Description = 'PWIS Windows connector'
$lnk.Save()
Say "starts at sign-in: $Shortcut"

if (-not $NoStart) {
  Start-Process -FilePath (Join-Path $env:WINDIR 'System32\wscript.exe') -ArgumentList "`"$Launcher`""
  Say "running. Log: $(Join-Path $Home_ 'agent.log')"
}
Say "Voice notes: drop audio into $voiceDir; each becomes a note to approve on the approvals page."

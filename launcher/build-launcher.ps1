param(
    [Parameter(Mandatory = $true)] [string] $Core,
    [Parameter(Mandatory = $true)] [string] $Loader,
    [string] $Out = "",
    [string] $Icon = "",
    [string] $Manifest = ""
)

$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
if (!$Out) { $Out = Join-Path $here "..\GithubSearch.exe" }
if (!$Icon) { $Icon = Join-Path $here "..\src-tauri\icons\icon.ico" }
if (!$Manifest) { $Manifest = Join-Path $here "..\src-tauri\app.manifest" }
$csc = "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if (!(Test-Path $csc)) { throw "找不到 .NET Framework csc.exe：$csc" }
if (!(Test-Path $Core)) { throw "找不到内核 exe：$Core" }
if (!(Test-Path $Loader)) { throw "找不到 WebView2Loader.dll：$Loader" }

$tmp = Join-Path $env:TEMP ("ghsearch-launcher-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force $tmp | Out-Null
$coreGz = Join-Path $tmp "core.gz"
$loaderGz = Join-Path $tmp "loader.gz"

function Compress-File([string]$src, [string]$dst) {
    $in = [IO.File]::OpenRead($src)
    try {
        $out = [IO.File]::Create($dst)
        try {
            $gz = New-Object IO.Compression.GZipStream($out, [IO.Compression.CompressionMode]::Compress)
            try { $in.CopyTo($gz) } finally { $gz.Dispose() }
        } finally { $out.Dispose() }
    } finally { $in.Dispose() }
}

Compress-File $Core $coreGz
Compress-File $Loader $loaderGz

$outDir = Split-Path -Parent $Out
if ($outDir -and !(Test-Path $outDir)) { New-Item -ItemType Directory -Force $outDir | Out-Null }

& $csc /nologo /target:winexe /optimize+ /r:System.Web.Extensions.dll /r:System.Security.dll `
    "/win32icon:$Icon" "/win32manifest:$Manifest" `
    "/resource:$coreGz,ghcore" "/resource:$loaderGz,ghloader" `
    "/out:$Out" "$PSScriptRoot\Launcher.cs"

if ($LASTEXITCODE -ne 0) { throw "csc 编译失败" }
Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
Write-Host "已生成单文件：$Out"
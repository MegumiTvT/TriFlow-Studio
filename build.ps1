param(
  [string]$SdkPath = $env:WEBVIEW2_SDK
)
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

$requiredDlls = @(
  @{ Name = 'Microsoft.Web.WebView2.Core.dll'; Rel = 'lib/net462/Microsoft.Web.WebView2.Core.dll' },
  @{ Name = 'Microsoft.Web.WebView2.WinForms.dll'; Rel = 'lib/net462/Microsoft.Web.WebView2.WinForms.dll' },
  @{ Name = 'WebView2Loader.dll'; Rel = 'runtimes/win-x64/native/WebView2Loader.dll' }
)

$missing = $requiredDlls | Where-Object { -not (Test-Path $_.Name) }
if ($missing.Count -gt 0) {
  if (-not $SdkPath -or -not (Test-Path $SdkPath)) {
    $SdkPath = Join-Path $PSScriptRoot '.webview2-sdk'
    if (-not (Test-Path (Join-Path $SdkPath 'lib/net462/Microsoft.Web.WebView2.Core.dll'))) {
      Write-Host 'Downloading official Microsoft.Web.WebView2 NuGet package...'
      New-Item -ItemType Directory -Force -Path $SdkPath | Out-Null
      $nupkg = Join-Path $SdkPath 'webview2.zip'
      Invoke-WebRequest -UseBasicParsing -Uri 'https://www.nuget.org/api/v2/package/Microsoft.Web.WebView2' -OutFile $nupkg
      Expand-Archive -Force -Path $nupkg -DestinationPath $SdkPath
      Remove-Item -Force $nupkg -ErrorAction SilentlyContinue
    }
  }
  foreach ($item in $requiredDlls) {
    $src = Join-Path $SdkPath $item.Rel
    if (-not (Test-Path $src)) { throw "Missing WebView2 DLL: $src" }
    if ((Get-AuthenticodeSignature $src).Status -ne 'Valid') { throw "Invalid Authenticode signature: $src" }
    Copy-Item -Force $src (Join-Path $PSScriptRoot $item.Name)
  }
}

foreach ($item in $requiredDlls) {
  if ((Get-AuthenticodeSignature $item.Name).Status -ne 'Valid') { throw "Invalid Authenticode signature: $($item.Name)" }
}

$iconArg = if (Test-Path 'app.ico') { '/win32icon:app.ico' } else { $null }
& "$env:windir/Microsoft.NET/Framework64/v4.0.30319/csc.exe" /nologo /target:winexe /platform:x64 /codepage:65001 $iconArg /out:TriFlow.exe /r:Microsoft.Web.WebView2.Core.dll /r:Microsoft.Web.WebView2.WinForms.dll /r:System.Windows.Forms.dll /r:System.Drawing.dll Desktop.cs
if ($LASTEXITCODE) { throw 'Build failed' }
Write-Host 'Build succeeded: TriFlow.exe'

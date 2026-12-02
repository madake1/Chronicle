param(
    [Parameter(Mandatory = $true)][string]$Keystore,
    [string]$Alias = 'chronicle-android',
    [switch]$Instrumentation,
    [switch]$DiskQa,
    [string]$OutputRoot = (Join-Path $PSScriptRoot 'build')
)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
if (-not $env:ANDROID_HOME -or -not $env:JAVA_HOME -or -not $env:CHRONICLE_ANDROID_SIGNING_PASSWORD) {
    throw 'Set ANDROID_HOME, JAVA_HOME and CHRONICLE_ANDROID_SIGNING_PASSWORD.'
}
$signingFile = (Resolve-Path -LiteralPath $Keystore).Path
$sdk = Join-Path $env:ANDROID_HOME 'build-tools/36.0.0'
$platform = Join-Path $env:ANDROID_HOME 'platforms/android-35/android.jar'
$jdk = Join-Path $env:JAVA_HOME 'bin'
$version = Get-Content -Raw (Join-Path $PSScriptRoot 'version.json') | ConvertFrom-Json
function Run-Tool($Executable, [string[]]$Arguments) {
    & $Executable @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Executable failed ($LASTEXITCODE)." }
}
Push-Location $repo
try {
    $commit = git rev-parse HEAD
    if ($LASTEXITCODE -ne 0) { throw 'Cannot resolve Git commit.' }
    $short = $commit.Substring(0, 12)
    $buildId = [guid]::NewGuid().ToString('N').Substring(0, 8)
    $output = Join-Path $OutputRoot "$short-$buildId"
    $assets = Join-Path $output 'assets'
    $classes = Join-Path $output 'classes'
    $dex = Join-Path $output 'dex'
    New-Item -ItemType Directory -Path $assets,$classes,$dex -Force | Out-Null
    Run-Tool node @('android/build-web.mjs', $assets)
    [ordered]@{commit=$commit; versionName=$version.versionName; versionCode=$version.versionCode; minSdk=$version.minSdk;
        targetSdk=$version.targetSdk} | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $assets 'build-info.json') -Encoding utf8NoBOM
    $sources = @(Get-ChildItem -LiteralPath (Join-Path $PSScriptRoot 'src') -Filter '*.java' -Recurse | ForEach-Object FullName)
    $manifest = Join-Path $PSScriptRoot 'AndroidManifest.xml'
    $variant = 'Android'
    if ($Instrumentation -or $DiskQa) {
        $sources += @(Get-ChildItem -LiteralPath (Join-Path $PSScriptRoot 'test-src') -Filter '*.java' -Recurse | ForEach-Object FullName)
        $manifest = Join-Path $PSScriptRoot 'TestManifest.xml'
        $variant = 'Android-test'
    }
    if ($DiskQa) {
        $manifest = Join-Path $PSScriptRoot 'DiskQaManifest.xml'
        $variant = 'Android-diskqa'
    }
    Run-Tool (Join-Path $jdk 'javac.exe') (@('--release','17','-encoding','UTF-8','-classpath',$platform,'-d',$classes) + $sources)
    $classesJar = Join-Path $output 'classes.jar'
    Run-Tool (Join-Path $jdk 'jar.exe') @('cf',$classesJar,'-C',$classes,'.')
    Run-Tool (Join-Path $sdk 'd8.bat') @('--release','--lib',$platform,'--min-api',"$($version.minSdk)",'--output',$dex,$classesJar)
    $unsigned = Join-Path $output 'unsigned.apk'
    Run-Tool (Join-Path $sdk 'aapt2.exe') @('link','-o',$unsigned,'-I',$platform,'-A',$assets,
        '--manifest',$manifest,'--min-sdk-version',"$($version.minSdk)",
        '--target-sdk-version',"$($version.targetSdk)",'--version-code',"$($version.versionCode)",
        '--version-name',$version.versionName)
    Run-Tool (Join-Path $jdk 'jar.exe') @('uf',$unsigned,'-C',$dex,'classes.dex')
    $aligned = Join-Path $output 'aligned.apk'
    Run-Tool (Join-Path $sdk 'zipalign.exe') @('-f','-P','16','4',$unsigned,$aligned)
    $apk = Join-Path $output "Chronicle-$variant-$($version.versionName)-$short.apk"
    Run-Tool (Join-Path $sdk 'apksigner.bat') @('sign','--ks',$signingFile,'--ks-key-alias',$Alias,
        '--ks-pass','env:CHRONICLE_ANDROID_SIGNING_PASSWORD','--key-pass','env:CHRONICLE_ANDROID_SIGNING_PASSWORD',
        '--out',$apk,$aligned)
    Run-Tool (Join-Path $sdk 'apksigner.bat') @('verify','--print-certs',$apk)
    $hash = (Get-FileHash -LiteralPath $apk -Algorithm SHA256).Hash.ToLowerInvariant()
    "$hash  $(Split-Path -Leaf $apk)" | Set-Content -LiteralPath "$apk.sha256" -Encoding ascii
    Write-Output "APK: $apk"
    Write-Output "SHA-256: $hash"
} finally { Pop-Location }

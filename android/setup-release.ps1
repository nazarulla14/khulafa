$jdkHome = Join-Path $HOME '.gradle\jdks\eclipse_adoptium-21-amd64-windows.2'
$keytool = Join-Path $jdkHome 'bin\keytool.exe'
$jarsigner = Join-Path $jdkHome 'bin\jarsigner.exe'
$sdkRoot = Join-Path $env:LOCALAPPDATA 'Android\Sdk'
$keystore = Join-Path $HOME 'khulafa-upload.jks'
$pendingKeystore = Join-Path $HOME 'khulafa-upload.pending.jks'

if (-not (Test-Path -LiteralPath $keytool -PathType Leaf)) {
    throw "JDK keytool not found: $keytool"
}
if (-not (Test-Path -LiteralPath $jarsigner -PathType Leaf)) {
    throw "JDK jarsigner not found: $jarsigner"
}
if (-not (Test-Path -LiteralPath (Join-Path $sdkRoot 'platform-tools') -PathType Container)) {
    throw "Android SDK not found: $sdkRoot"
}

if (-not (Test-Path -LiteralPath $keystore -PathType Leaf)) {
    if (Test-Path -LiteralPath $pendingKeystore) {
        throw "Remove or inspect the incomplete keystore first: $pendingKeystore"
    }

    try {
        & $keytool -genkeypair -v -keystore $pendingKeystore -alias khulafa-upload -keyalg RSA -keysize 2048 -validity 10000
        if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $pendingKeystore -PathType Leaf)) {
            throw 'Keystore generation failed.'
        }
        Move-Item -LiteralPath $pendingKeystore -Destination $keystore
    } finally {
        if (Test-Path -LiteralPath $pendingKeystore -PathType Leaf) {
            Remove-Item -LiteralPath $pendingKeystore -Force
        }
    }
}

$storePassword = Read-Host 'Keystore password' -AsSecureString
$keyPassword = Read-Host 'Key password' -AsSecureString
$env:JAVA_HOME = $jdkHome
$env:ANDROID_HOME = $sdkRoot
$env:ANDROID_SDK_ROOT = $sdkRoot
$env:PATH = "$jdkHome\bin;$sdkRoot\platform-tools;$env:PATH"
$env:KHULAFA_RELEASE_STORE_FILE = $keystore
$env:KHULAFA_RELEASE_KEY_ALIAS = 'khulafa-upload'
$env:KHULAFA_RELEASE_STORE_PASSWORD = [System.Net.NetworkCredential]::new('', $storePassword).Password
$env:KHULAFA_RELEASE_KEY_PASSWORD = [System.Net.NetworkCredential]::new('', $keyPassword).Password

Push-Location $PSScriptRoot
try {
    & .\gradlew.bat --no-daemon bundleRelease
    if ($LASTEXITCODE -ne 0) {
        throw 'Gradle release build failed.'
    }

    $aab = Join-Path $PSScriptRoot 'app\build\outputs\bundle\release\app-release.aab'
    $verification = (& $jarsigner -verify $aab 2>&1 | Out-String)
    if ($LASTEXITCODE -ne 0 -or $verification -match 'jar is unsigned' -or $verification -notmatch 'jar verified') {
        throw "The generated AAB did not pass signature verification: $aab"
    }
    Write-Output "Signed AAB verified: $aab"
} finally {
    Pop-Location
    Remove-Item Env:KHULAFA_RELEASE_STORE_FILE,Env:KHULAFA_RELEASE_STORE_PASSWORD,Env:KHULAFA_RELEASE_KEY_ALIAS,Env:KHULAFA_RELEASE_KEY_PASSWORD -ErrorAction SilentlyContinue
    Remove-Variable storePassword,keyPassword -ErrorAction SilentlyContinue
}

powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\android\setup-release.ps1

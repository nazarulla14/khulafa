# Android release signing

Release builds now require a keystore and fail instead of silently producing an
unsigned Play bundle. Keep the keystore and passwords private and backed up:
Android updates must continue to use the same signing identity.

Run these commands from the repository root in PowerShell. This machine's
Gradle JDK includes `keytool`; the commands use that JDK without relying on
`PATH`:

```powershell
$jdkHome = Join-Path $HOME '.gradle\jdks\eclipse_adoptium-21-amd64-windows.2'
$keytool = Join-Path $jdkHome 'bin\keytool.exe'
$keystore = Join-Path $HOME 'khulafa-upload.jks'
if (-not (Test-Path -LiteralPath $keytool)) { throw "JDK keytool not found: $keytool" }
if (Test-Path -LiteralPath $keystore) { throw "Keystore already exists; do not overwrite it: $keystore" }
& $keytool -genkeypair -v -keystore $keystore -alias khulafa-upload -keyalg RSA -keysize 2048 -validity 10000
```

Keytool prompts for the passwords and certificate details. Keep the keystore
outside this repository, back it up securely, and never send the keystore or
passwords to anyone. Losing it can prevent future updates from using the same
signing identity.

Then build the signed AAB from the same repository-root PowerShell window.
Enter the passwords privately when prompted:

```powershell
$jdkHome = Join-Path $HOME '.gradle\jdks\eclipse_adoptium-21-amd64-windows.2'
$keystore = Join-Path $HOME 'khulafa-upload.jks'
$repoRoot = (Get-Location).Path
$androidDir = Join-Path $repoRoot 'android'
$sdkRoot = Join-Path $env:LOCALAPPDATA 'Android\Sdk'
if (-not (Test-Path -LiteralPath $keystore -PathType Leaf)) { throw "Create the keystore first: $keystore" }
if (-not (Test-Path -LiteralPath (Join-Path $androidDir 'gradlew.bat') -PathType Leaf)) { throw 'Run this from the repository root.' }
$env:JAVA_HOME = $jdkHome
$env:ANDROID_HOME = $sdkRoot
$env:ANDROID_SDK_ROOT = $sdkRoot
$env:PATH = "$jdkHome\bin;$sdkRoot\platform-tools;$env:PATH"
$env:KHULAFA_RELEASE_STORE_FILE = $keystore
$env:KHULAFA_RELEASE_KEY_ALIAS = 'khulafa-upload'
$storePassword = Read-Host 'Keystore password' -AsSecureString
$keyPassword = Read-Host 'Key password' -AsSecureString
$env:KHULAFA_RELEASE_STORE_PASSWORD = [System.Net.NetworkCredential]::new('', $storePassword).Password
$env:KHULAFA_RELEASE_KEY_PASSWORD = [System.Net.NetworkCredential]::new('', $keyPassword).Password
Push-Location $androidDir
try {
    .\gradlew.bat --no-daemon bundleRelease
    if ($LASTEXITCODE -ne 0) { throw 'Gradle release build failed.' }

    $aab = Join-Path $androidDir 'app\build\outputs\bundle\release\app-release.aab'
    $jarsigner = Join-Path $jdkHome 'bin\jarsigner.exe'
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
```

The keystore must already exist at the configured path. The signing passwords
are read from the build process environment and are not written into the
project's Gradle files. `--no-daemon` and the cleanup block limit how long
these values remain available to local build processes.

Signing alone does not make the current app ready for store release. The app
still uses local-only storage and contains demo accounts; connect and verify
the production authentication/data backend and remove demo credentials before
publishing.

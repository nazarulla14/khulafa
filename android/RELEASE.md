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
$repoRoot = (Get-Location).Path
$androidDir = Join-Path $repoRoot 'android'
$sdkRoot = Join-Path $env:LOCALAPPDATA 'Android\Sdk'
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

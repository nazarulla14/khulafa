# Android release signing

Release builds now require a keystore and fail instead of silently producing an
unsigned Play bundle. Keep the keystore and passwords private and backed up:
Android updates must continue to use the same signing identity.

Create an upload keystore on your own computer with a trusted JDK's
`keytool`. Keep it outside this repository. Do not send the keystore or its
passwords to anyone.

In PowerShell, set the four environment variables in the same terminal before
building. Enter the passwords privately when prompted:

```powershell
$env:KHULAFA_RELEASE_STORE_FILE = Join-Path $HOME 'khulafa-upload.jks'
$env:KHULAFA_RELEASE_KEY_ALIAS = 'khulafa-upload'
$storePassword = Read-Host 'Keystore password' -AsSecureString
$keyPassword = Read-Host 'Key password' -AsSecureString
$env:KHULAFA_RELEASE_STORE_PASSWORD = [System.Net.NetworkCredential]::new('', $storePassword).Password
$env:KHULAFA_RELEASE_KEY_PASSWORD = [System.Net.NetworkCredential]::new('', $keyPassword).Password
.\gradlew.bat bundleRelease
```

The keystore must already exist at the configured path. The signing passwords
are read from the current process environment and are not written into the
project's Gradle files. Close the terminal when finished to clear these
environment values.

Signing alone does not make the current app ready for store release. The app
still uses local-only storage and contains demo accounts; connect and verify
the production authentication/data backend and remove demo credentials before
publishing.

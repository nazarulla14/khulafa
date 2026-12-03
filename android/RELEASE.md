# Android release signing

Release builds now require a keystore and fail instead of silently producing an
unsigned Play bundle. Keep the keystore and passwords private and backed up:
Android updates must continue to use the same signing identity.

Close Android Studio first so it does not hold Gradle output files open. From
the repository root, run:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\android\setup-release.ps1
```

The execution-policy override applies only to this PowerShell process; it does
not change the machine's policy.

The script creates the upload keystore at `$HOME\khulafa-upload.jks` only if
one does not exist, prompts for passwords locally, builds the AAB, and checks
its signature. Keep the keystore backed up outside the repository and never
send it or its passwords to anyone. Losing it can prevent future updates from
using the same signing identity. Passwords are removed from the current
process environment when the build ends.

Signing alone does not make the current app ready for store release. The app
still uses local-only storage and contains demo accounts; connect and verify
the production authentication/data backend and remove demo credentials before
publishing.

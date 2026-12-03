# Android release signing

Release builds now require a keystore and fail instead of silently producing an
unsigned Play bundle. Keep the keystore and passwords private and backed up:
Android updates must continue to use the same signing identity.

Close Android Studio first so it does not hold Gradle output files open. In
File Explorer, double-click `Sign Android test bundle.bat` in the repository
root. Do not paste commands into `setup-release.ps1`.

The script creates a fresh first-release upload keystore at
`$HOME\khulafa-upload-first-release.jks` only if one does not exist, prompts for
its passwords locally, builds the AAB, and checks its signature. The original
`$HOME\khulafa-upload.jks` and prior replacement keystore are left untouched.
Since this app has not yet been uploaded, the fresh key can be used for its
first release. Keep it backed up outside the repository and never send it or
its passwords to anyone. Losing it can prevent future updates from using the
same signing identity. Passwords are removed from the current process
environment when the build ends.

When `keytool` asks for the key password, press Enter to reuse the keystore
password. Later, enter that same password at both signing-script prompts. Save
it in a password manager before continuing.

Signing alone does not make the current app ready for store release. The app
still uses local-only storage and contains demo accounts; connect and verify
the production authentication/data backend and remove demo credentials before
publishing.

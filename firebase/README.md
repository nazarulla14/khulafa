# Firebase Authentication

Firebase remains the identity provider for KHULAFA. Email/password accounts
and custom-token sign-in are managed by Firebase Authentication; the browser
does not read or write Firestore. Profiles, branches, inventory, and audit
records are stored by the authenticated Render API in PostgreSQL.

1. Register the Firebase web app and keep its public web configuration in
   `index.html`. Never put a service-account key in the client.
2. Enable **Authentication → Sign-in method → Email/Password**.
3. Configure the Render API and PostgreSQL by following
   [`api/README.md`](../api/README.md). The API verifies Firebase ID tokens and
   uses the Firebase Admin SDK service-account secret stored in Render.
4. Set `INITIAL_SUPER_ADMIN_EMAIL` in Render to the exact account allowed to
   bootstrap the first Super Admin. Sign up with that email, verify it, and
   sign in after the API is ready.

The checked-in Firestore rules and Cloud Functions are from the previous
Firestore-backed version. They are no longer used by the web client and are
not part of the Firebase deployment configuration. Do not delete the old
Firestore database until its data has been copied and verified in PostgreSQL.

# Firebase setup

The app is connected to Firebase Authentication and Firestore. Configure and
deploy backend rules and functions before enabling production use.

## Create the Firebase project

1. Create a Firebase project in the Firebase console.
2. Add a Web app to the project and copy its Firebase web configuration. The
   web configuration is intended for client apps; never use a service-account
   private key in the app.
3. In **Authentication → Sign-in method**, enable **Email/Password**.
4. Create a **Cloud Firestore** database.
5. Install the Firebase CLI locally, sign in, select your project with
   `firebase use --add`, and deploy the checked-in rules and function from the
   repository root.
6. Create the first administrator account in Firebase Authentication. For a
   standard admin, create its `profiles/{auth uid}` document in Firestore
   Console with the matching email, `role: "ADMIN"`, and `status: "ACTIVE"`.
   To bootstrap the first Super Admin instead, configure
   `INITIAL_SUPER_ADMIN_EMAIL` during Functions deployment, create the account
   through the app, verify that email, and sign in after App Check is configured.
   The callable promotes only that verified account and activates its profile.
   Do not allow public self-registration to assign a role, status, or branch.
7. Add real branch documents in the `branches` collection. Do not assume the
   demo branches or inventory in the app have been uploaded.

## Collections

- `profiles/{uid}`: account profile, approval status, role, branch, language,
  and limits.
- `branches/{branchId}`: branch details and active status.
- `inwardEntries/{entryId}` and `outwardEntries/{entryId}`: inventory entries.
- `auditLogs/{logId}`: append-only audit events.

New self-registrations are restricted by the rules to pending Cashier profiles
with no assigned branch. An administrator must approve regular profiles and
assign their role and branch; only the configured, verified Super Admin
bootstrap can activate itself.

The rules restrict access by active account, role, and branch. The
`mutateInventory` callable enforces spending limits, stock balances, and audit
record creation transactionally; deploy both Functions and rules before
production, and do not rely on client-side validation for these controls.

Users can sign in with email/password directly or mobile/password through the
`signInWithMobile` callable function. Mobile sign-in resolves the profile on
the server, verifies the password with Firebase Authentication, then returns a
custom token; it does not expose profile email addresses to the client.
Cloud Functions run on Node.js 22.

Before deploying Cloud Functions:

1. Add a reCAPTCHA Enterprise site key for the app's domains in Firebase App Check and
   set `appCheckSiteKey` in the Firebase initialization block in `index.html`.
   The callable function requires a valid App Check token.
2. Deploy with `firebase deploy --only firestore:rules,functions`.
3. Configure `FIREBASE_WEB_API_KEY` when prompted for the Cloud Functions
   parameter. Use the project's Firebase web API key; it is a client API key,
   not a service-account credential.
4. Configure `INITIAL_SUPER_ADMIN_EMAIL` when prompted, using the exact email
   that should receive the initial Super Admin role.
5. Ensure the project is on a Firebase plan that supports Cloud Functions.

Do not disable App Check or expose a phone-to-email lookup from the client.
Passwords remain managed by Firebase Authentication and are never stored in
Firestore.

`ADMIN` and `SUPER_ADMIN` both have full in-app access across branches. The
bootstrap callable requires authentication, App Check, a verified email, and
an exact match with the deployment-time `INITIAL_SUPER_ADMIN_EMAIL` parameter.

The Firebase project must exist before the client can be connected. After
creating it, register the web app and keep its public Firebase web config
available for the client integration. Firebase web config is not a substitute
for Firestore rules; never add a service-account key or Admin SDK credential
to the client.

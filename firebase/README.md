# Firebase setup

The app currently runs from local browser storage and demo accounts. These
rules and instructions prepare the Firebase backend; they do not connect the
app or upload any data. Do not publish the app as an online production system
until the Firebase client integration and the authorization checks have been
implemented and tested.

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
6. Create the first administrator account in Firebase Authentication. Create
   its `profiles/{auth uid}` document in Firestore Console with the matching
   email, `role: "ADMIN"`, and `status: "ACTIVE"`. Do not allow public
   self-registration to assign a role, status, or branch.
7. Add real branch documents in the `branches` collection. Do not assume the
   demo branches or inventory in the app have been uploaded.

## Collections

- `profiles/{uid}`: account profile, approval status, role, branch, language,
  and limits.
- `branches/{branchId}`: branch details and active status.
- `inwardEntries/{entryId}` and `outwardEntries/{entryId}`: inventory entries.
- `auditLogs/{logId}`: append-only audit events.

New self-registrations are restricted by the rules to pending Cashier profiles
with no assigned branch. An administrator must approve each profile and assign
its role and branch.

The rules restrict access by active account, role, and branch. They do not
enforce aggregate daily spending limits or transactionally prevent concurrent
outward entries from overselling stock. Before production, move those checks
to trusted Cloud Functions or another server-side transactional backend; do
not rely on client-side validation for these controls.

Users can sign in with email/password directly or mobile/password through the
`signInWithMobile` callable function. Mobile sign-in resolves the profile on
the server, verifies the password with Firebase Authentication, then returns a
custom token; it does not expose profile email addresses to the client.

Before deploying mobile sign-in:

1. Add a reCAPTCHA v3 site key for the app's domains in Firebase App Check and
   set `appCheckSiteKey` in the Firebase initialization block in `index.html`.
   The callable function requires a valid App Check token.
2. Deploy with `firebase deploy --only firestore:rules,functions`.
3. Configure `FIREBASE_WEB_API_KEY` when prompted for the Cloud Functions
   parameter. Use the project's Firebase web API key; it is a client API key,
   not a service-account credential.

Do not disable App Check or expose a phone-to-email lookup from the client.
Passwords remain managed by Firebase Authentication and are never stored in
Firestore.

The Firebase project must exist before the client can be connected. After
creating it, register the web app and keep its public Firebase web config
available for the client integration. Firebase web config is not a substitute
for Firestore rules; never add a service-account key or Admin SDK credential
to the client.

# Render API and PostgreSQL

The web app keeps Firebase Authentication for identity. All application data is
served by this API and stored in Render PostgreSQL; the browser never connects
directly to PostgreSQL.

## Provision and deploy

1. Create a Render PostgreSQL database and a Node web service in the same
   region. Select a database plan that fits your budget; Render may charge for
   either service.
2. Set the API service root directory to `api`, build command to `npm install`,
   and start command to `npm start`.
3. Open the database's SQL console and run [`schema.sql`](./schema.sql) once.
4. Configure these web-service environment variables in Render:
   - `DATABASE_URL`: the database's **internal** connection URL.
   - `FIREBASE_SERVICE_ACCOUNT_JSON`: the full service-account JSON for the
     same Firebase project used by the web client. Keep it only in Render's
     secret environment settings.
   - `FIREBASE_WEB_API_KEY`: the Firebase project's web API key, needed for
     mobile/password sign-in.
   - `INITIAL_SUPER_ADMIN_EMAIL`: the exact email allowed to bootstrap the
     first Super Admin.
   - `CORS_ORIGINS`: comma-separated, exact browser origins, including scheme
     (for example `https://khulafa.example`). Do not include paths or trailing
     slashes.
5. Deploy the service, then confirm `https://<service>.onrender.com/health`
   returns `{"status":"ok"}`.
6. Put the API's base URL into the `render-api-url` meta tag in the canonical
   [`index.html`](../index.html), for example
   `<meta name="render-api-url" content="https://<service>.onrender.com">`.
   Include the static web app's production origin in `CORS_ORIGINS`, run
   `npm run web:copy` from the repository root, and publish the generated
   `www` directory using your chosen static host.
7. Enable Email/Password in Firebase Authentication. Register the configured
   Super Admin account in the web app, verify that email, and sign in. The
   API promotes only that verified account. New staff register with their own
   email/password; an Admin then assigns their role, status, and branch.

Never put the Firebase service-account JSON or the PostgreSQL URL in the
browser, repository, or a committed environment file. Do not expose the API
until its database, Firebase credentials, CORS origins, and Super Admin email
are configured.

## Migrating existing Firestore data

The migration command copies existing branches, profiles, inventory entries,
and audit logs into PostgreSQL. Pause writes to the old app during the final
copy and cutover. In the deployed API service's shell, run
`npm run migrate:firestore`; it uses the service-account and database secrets
already configured for that service. It is safe to rerun: entry IDs and source
audit IDs are deduplicated. Review the migration output and verify key totals
before switching the public web app to the API.

The Admin panel's **Import this device's saved data** action is separate: it
imports a browser's preserved local inventory backup, not Firestore data.
Do not import that backup if it contains the same entries already copied by
the Firestore migration, or those records will be duplicated.

## API behavior

- Every protected request verifies a Firebase ID token server-side.
- Profile registration always creates a pending Cashier; users cannot assign
  their own role, branch, status, or spending limits.
- Branch and account administration requires an active Admin. Only a
  Super Admin can change Super Admin access, and the last active Super Admin
  cannot be removed.
- Inventory writes use PostgreSQL transactions and advisory locks to enforce
  branch stock, account limits, ownership, edit windows, and audit records.
- `npm test` runs the focused API access-control tests. Run it from `api`.

# Supabase setup

The migration creates the cloud schema and row-level access policies. It does
not copy data from the app's local storage or add any branch or inventory
records.

1. Create a Supabase project and keep its database password private.
2. In the SQL Editor, run `migrations/20260612000100_initial_schema.sql`.
3. Create the first Auth user in **Authentication → Users**.
4. In the SQL Editor, promote that account to the initial administrator, using
   the email address of the Auth user you just created:

   ```sql
   update public.profiles p
   set role = 'ADMIN', status = 'ACTIVE', branch_id = null
   from auth.users u
   where p.id = u.id
     and lower(u.email) = lower('YOUR_ADMIN_EMAIL');
   ```

   Confirm that exactly one row was updated. This manual bootstrap is needed
   because a public sign-up must never be able to grant itself administrator
   access.
5. Add the real branches and assign approved staff through the admin workflow.
   New Auth sign-ups are always created as pending Cashiers; client-supplied
   role, status, and branch values are ignored. Assign a branch when approving
   each account.

Only the project URL and publishable/anon key belong in a client app. Never
put a `service_role` key or database password in the app.

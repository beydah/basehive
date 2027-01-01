# Sign-in and email

This page is about the people who use **your app**. The team that uses the panel is managed on the **Team** page.

Everything is off in a new project: only you can add users. The settings are in the panel under **Project settings > Sign-in & email**, or at `GET` and `PUT /admin/v1/projects/<project>/sign-in`.

The examples use the unmodified Supabase client:

```js
import { createClient } from "@supabase/supabase-js";
const db = createClient("https://db.example.com/p/shop", "bh_publishable_...");
```

## Settings

| Setting | Meaning |
| --- | --- |
| Anyone can sign up | People can open an account themselves. They get the role `authenticated`, so check your row policies first. |
| Confirm new addresses | On by default. New people can sign in only after they opened the link in an email. |
| Sign-in links and codes | People can sign in with a link or a 6-digit code instead of a password. |
| Site address | Where people return after signing in or opening a link. |
| Other return addresses | More addresses that are allowed; see [below](#return-addresses). |
| Email server | SMTP server, account and sender; needed for confirmation, links and password resets. |
| Emails per hour | How many emails one internet address and the whole project may ask for; see [limits](#limits). |
| Google and GitHub | Client ID and client secret of your own app there. |

Keep **Confirm new addresses** on if you use Google, GitHub or email links together with passwords. Without it somebody can open an account with the address of another person, set a password, and keep access when the real owner signs in later.

## Email server

Choose your provider, and the panel fills in the server and shows what to do there:

| Provider | Server and port | Username | Password |
| --- | --- | --- | --- |
| Gmail, Google Workspace | `smtp.gmail.com`, 587 | the email address | an [app password](https://myaccount.google.com/apppasswords); needs 2-Step Verification |
| Resend | `smtp.resend.com`, 587 | `resend` | an [API key](https://resend.com/api-keys); the domain has to be verified |
| Brevo | `smtp-relay.brevo.com`, 587 | the login on the [SMTP page](https://app.brevo.com/settings/keys/smtp) | an SMTP key from there, not an API key |
| Microsoft 365 | `smtp.office365.com`, 587 | the address of the mailbox | its password; an administrator has to allow "Authenticated SMTP" for the mailbox |

With another provider use the SMTP details from its help pages. Port 465 uses TLS from the start; every other port must offer STARTTLS. Servers in a private network are refused unless `BASEHIVE_ALLOW_PRIVATE_HOSTS=1` is [set](configuration.md#access).

After saving, press **Send a test email**. If a later email fails, the reason is shown on the same page.

Emails are sent for: confirmation of a new address, sign-in link and code, invitation, password reset, change of the email address, and a note to the old address after a change. The texts are built in; you choose the sender and the language. To send your own emails instead, see [Your own emails](#your-own-emails).

A link and its code work once and expire after one hour. After five wrong codes the code is locked. A link scanner that only sends `HEAD` requests does not use up a link.

## Sign-up with email and password

```js
const { data, error } = await db.auth.signUp({
  email,
  password, // at least 8 characters, at most 72 bytes
  options: { data: { name: "Ada" }, emailRedirectTo: "https://example.com/welcome" },
});
// data.session is null until the address is confirmed
```

If the address already has a confirmed account, no email is sent and the answer looks like a new account, except that `data.user.identities` is empty, as in Supabase. With **Confirm new addresses** off, the answer is the error `user_already_exists`.

```js
await db.auth.signInWithPassword({ email, password });
await db.auth.resend({ type: "signup", email }); // the first email got lost
```

## Links and codes

```js
await db.auth.signInWithOtp({ email, options: { emailRedirectTo: "https://example.com/" } });

// if the person types the code instead of opening the link
await db.auth.verifyOtp({ email, token: "123456", type: "email" });
```

New addresses only get an account this way while sign-up is on.

## Forgotten password

```js
await db.auth.resetPasswordForEmail(email, { redirectTo: "https://example.com/new-password" });

// on that page, after the person opened the link
await db.auth.updateUser({ password: "the new password" });
```

A new password closes the other sessions of the user.

## Google

1. Open the [Google Cloud console](https://console.cloud.google.com/auth/clients) and create a client of the type **Web application**.
2. Add the callback address as an **Authorized redirect URI**: `https://db.example.com/p/shop/auth/v1/callback`. The panel shows the exact address of your project.
3. Copy the client ID and the client secret into BaseHive and turn it on.

## GitHub

1. Open **Settings > Developer settings > OAuth Apps** on [GitHub](https://github.com/settings/developers) and create an app.
2. Enter the callback address as **Authorization callback URL**.
3. Create a client secret, copy both values into BaseHive and turn it on.

In your app, for either of them:

```js
await db.auth.signInWithOAuth({
  provider: "google", // or "github"
  options: { redirectTo: "https://example.com/" },
});
```

New people can only get in this way while sign-up is on. Existing users are found by their email address, but only if the provider has verified it. After that the id at the provider counts, so a changed address there does not matter.

If you use the address swap or move to another domain, the callback address changes only when the project address or `BASEHIVE_URL` changes; update it at Google and GitHub then.

## Second step with an authenticator app

People can protect their account with a 6-digit code from an app such as Google Authenticator, 1Password or Aegis. There is nothing to turn on in the panel; your app shows the two screens below.

Turning it on, for somebody who is signed in:

```js
const { data: factor } = await db.auth.mfa.enroll({ factorType: "totp", friendlyName: "Phone", issuer: "My shop" });
image.src = factor.totp.qr_code; // or show factor.totp.secret to type it in

// the person scans the picture and types the first code
const { error } = await db.auth.mfa.challengeAndVerify({ factorId: factor.id, code });
```

From then on, ask for the code after every sign-in:

```js
const { data: level } = await db.auth.mfa.getAuthenticatorAssuranceLevel();
if (level.currentLevel === "aal1" && level.nextLevel === "aal2") {
  const { data: factors } = await db.auth.mfa.listFactors();
  await db.auth.mfa.challengeAndVerify({ factorId: factors.totp[0].id, code });
}
```

**A screen alone protects no data.** Before the code is entered the person already has a session, only at the level `aal1`. Let the database check the level, with a restrictive policy on every table that matters:

```sql
create policy "second step for those who have one" on public.orders as restrictive to authenticated using (
  array[(select auth.jwt() ->> 'aal')] <@ (
    select case when count(id) > 0 then array['aal2'] else array['aal1', 'aal2'] end
    from auth.mfa_factors where user_id = (select auth.uid()) and status = 'verified'));
```

To demand a second step from everybody, use `((select auth.jwt() ->> 'aal') = 'aal2')` instead. Files, realtime and your own server need the same check; on the server, read `aal` from `db.auth.getClaims()`.

Good to know:

- Whoever has a second step needs it to change the password or the email address and to add or remove an authenticator app. A link from the mailbox is not enough.
- When the first authenticator app is turned on, the other sessions of that person end.
- A code works once. After five wrong codes in a row the app is blocked for 15 minutes, and longer each time it happens again.
- There are no recovery codes. Suggest a second authenticator app. If the phone is lost, open the person under **Users** in the panel and remove it there, or call `admin.auth.admin.mfa.deleteFactor({ userId, id })`. Make sure first that it is really that person: this ends all their sessions, and without another app the password is enough afterwards.
- Somebody who keeps entering wrong codes knows the password already. Set a new password for that person in the panel; a link for a forgotten password cannot do it while the second step is on.
- The secrets are encrypted with `BASEHIVE_SECRET`. If you open a backup on a server with another secret, people have to set up their app again after you have removed the old one.

## Return addresses

After a sign-in the browser goes to the address your app asked for (`emailRedirectTo` or `redirectTo`), if it is allowed. Otherwise it goes to the site address. Allowed are

- every page of the site address,
- addresses that match a line in **Other return addresses**.

`*` stands for any text without `/`, `**` for any text. In the host name a `*` may only stand at the start, and not directly in front of a top-level domain.

| Line | Allows |
| --- | --- |
| `https://app.example.com/**` | every page of this site |
| `https://*.preview.example.com/**` | every page of every preview |
| `http://localhost:3000/**` | your computer during development |
| `myapp://callback` | a mobile app |

## Server-side apps

With `@supabase/ssr`, or with `auth: { flowType: "pkce" }`, the browser returns with a one-time `?code=` instead of the session. Exchange it within five minutes, in the same browser that started the sign-in:

```js
await db.auth.exchangeCodeForSession(code);
```

If people sign in through your server instead of their browser, all of them come from one address, the one of your server, and share the [limits](#limits). Name the visitor in the header `Sb-Forwarded-For`, together with the secret key:

```js
const visitor = createClient("https://db.example.com/p/shop", process.env.BASEHIVE_SECRET_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
  global: { headers: { "Sb-Forwarded-For": visitorAddress } }, // a new client for each request
});
await visitor.auth.signInWithPassword({ email, password });
```

- Use this client only to sign people in. The secret key passes your row policies as long as nobody is signed in.
- Take the address from your host or your own proxy, such as `x-forwarded-for` on Vercel. If visitors can set it themselves, they can escape the limits.
- Send one address. Of several the last one counts, because a visitor can invent the earlier ones; Supabase takes the first. Without a readable address, or with the publishable key, BaseHive goes by the connection.
- The header changes who the limits count and the address stored with the session, nothing else. [Access rules](configuration.md#access) still look at the address of your server.

## Adding people yourself

In the panel: **Users > Add a user**, or **Users > Invite by email**. On your server, with the secret key:

```js
const admin = createClient("https://db.example.com/p/shop", process.env.BASEHIVE_SECRET_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});
await admin.auth.admin.createUser({ email, password, email_confirm: true, app_metadata: { role: "editor" } });
await admin.auth.admin.inviteUserByEmail(email);
```

Keep roles in `app_metadata`. People can change `user_metadata` themselves.

## Your own emails

`generateLink` creates the link without sending anything:

```js
const { data } = await admin.auth.admin.generateLink({ type: "magiclink", email });
data.properties.action_link; // the finished link
data.properties.hashed_token; // or for verifyOtp({ token_hash, type }) on your own page
data.properties.email_otp; // the 6-digit code
```

The types are `signup`, `invite`, `magiclink`, `recovery` and `email_change_new`.

## Limits

| What | Limit |
| --- | --- |
| Emails to one address | 1 per minute |
| Emails asked for from one IP address | 30 per hour, up to 1000 |
| Emails of one project | 500 per hour, up to 3000 |
| Failed sign-ins for one email address | 8 in 5 minutes from one IP address, 40 in 15 minutes in total |
| Failed sign-ins from one IP address | 120 in 5 minutes |
| Wrong codes of an authenticator app | 5 in a row |

You change the two limits for emails under **Project settings > Sign-in & email > Emails per hour**. People on the same Wi-Fi or behind the same mobile network often share one IP address: a café where guests sign in by email needs more than 30. IPv6 addresses count as one per network (`/64`).

Keep the limit of the project well above the one for an address: whoever uses it up stops the emails for everybody until the hour is over. Invitations and notices about a changed address are sent without counting. At most 1000 emails wait at a time; the panel shows when further ones could not be sent. The counts for emails and passwords start again when the server restarts.

Access tokens are valid for one hour; the client renews them by itself.

Not supported: SMS, anonymous users, SAML, other providers, passkeys, and recovery codes for app users.

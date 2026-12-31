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
| Google and GitHub | Client ID and client secret of your own app there. |

Keep **Confirm new addresses** on if you use Google, GitHub or email links together with passwords. Without it somebody can open an account with the address of another person, set a password, and keep access when the real owner signs in later.

## Email server

Use the SMTP details of your email provider. Port 465 uses TLS from the start; every other port must offer STARTTLS. Servers in a private network are refused unless `BASEHIVE_ALLOW_PRIVATE_HOSTS=1` is [set](configuration.md#access).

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

## Adding people yourself

In the panel: **Users > Add a user**, or **Users > Invite by email**. On your server, with the secret key:

```js
const admin = createClient("https://db.example.com/p/shop", process.env.BASEHIVE_SECRET_KEY, {
  auth: { persistSession: false },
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
| Emails asked for from one IP address | 30 per hour |
| Emails of one project | 500 per hour |
| Failed sign-ins for one email address | 8 in 5 minutes from one IP address, 40 in 15 minutes in total |
| Failed sign-ins from one IP address | 120 in 5 minutes |

Access tokens are valid for one hour; the client renews them by itself.

Not supported: SMS, anonymous users, SAML, other providers, and a second step for app users.

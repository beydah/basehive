# Connected apps

An app on Vercel, Netlify, Coolify or Dokploy needs the address of its project and a key. BaseHive can write both into the environment variables of the app and keep them up to date, so nobody copies keys by hand.

BaseHive itself does not run on Vercel or Netlify: it needs a server with Docker. These platforms run your app, and BaseHive is its backend.

## Connect an app

Open the project, then **API & connect > Connected apps > Connect an app**. You need to be allowed to manage keys.

1. Choose the platform and enter an access token, for Coolify and Dokploy also the address of their panel. Press **Show my apps**.
2. Pick the app from the list. BaseHive itself is not an app: its own service is left out of the list if it is known, and refused otherwise.
3. Choose what the app is made with. This fills in the names of the variables; you can change them.
4. Connect.

| Platform | Where the token is made |
| --- | --- |
| Vercel | [Account settings > Tokens](https://vercel.com/account/tokens); as **Scope** choose the team that owns the app |
| Netlify | [User settings > Personal access tokens](https://app.netlify.com/user/applications#personal-access-tokens) > **New access token** |
| Coolify | **Keys & Tokens > API Tokens > New Token**, with `read`, `write` and `deploy`; the API has to be on under **Settings > Advanced** |
| Dokploy | your name at the bottom of the menu > **Profile > API keys** |

Tokens are shown only once. When one runs out, the app keeps running, but BaseHive can send no new values.

The address must start with `https` and be reachable over the internet. If Coolify or Dokploy only answers over `http` or in a private network, the administrator of the server can allow that with [`BASEHIVE_ALLOW_PRIVATE_HOSTS`](configuration.md#access).

The names are the ones the Supabase guides use, so an existing app usually runs without a change:

| Made with | Address | Publishable key |
| --- | --- | --- |
| Next.js | `NEXT_PUBLIC_SUPABASE_URL` | `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, `NEXT_PUBLIC_SUPABASE_ANON_KEY` |
| Vite | `VITE_SUPABASE_URL` | `VITE_SUPABASE_PUBLISHABLE_KEY`, `VITE_SUPABASE_ANON_KEY` |
| Nuxt | `NUXT_PUBLIC_SUPABASE_URL` | `NUXT_PUBLIC_SUPABASE_KEY` |
| SvelteKit, Astro | `PUBLIC_SUPABASE_URL` | `PUBLIC_SUPABASE_PUBLISHABLE_KEY`, `PUBLIC_SUPABASE_ANON_KEY` |
| Expo | `EXPO_PUBLIC_SUPABASE_URL` | `EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, `EXPO_PUBLIC_SUPABASE_ANON_KEY` |

If the app already has one of these variables, BaseHive asks before it replaces the value.

**Also give it a secret key** is off for a good reason: this key reads and writes every row, whatever the policies say. Turn it on only for an app with server code of its own. You need the permissions for data, users and storage to do that. Names that build tools copy into the browser, such as `NEXT_PUBLIC_...`, are refused for it.

## What happens later

- **New values need a new build.** With **Build the app again** BaseHive starts it. The menu of a connection changes this later. On Vercel this needs a project with a Git repository.
- **The address of the server changes:** connected apps get the new one within a minute after the restart.
- **You restore a backup and [swap addresses](backups.md#restoring-a-project):** the app stays with the address. If the restored data does not know its keys, it gets new ones by itself.
- **New keys:** the menu of a connection replaces them. The old ones stop after one day. If BaseHive does not build the app for you, or the build failed, build it yourself before that.
- **Disconnect:** BaseHive removes the variables it wrote, and the keys of this connection stop working at once. Other connections and keys are not touched.

Every connection has keys of its own; on the page **API keys** they carry the name of the app. The access token is stored encrypted, because it is needed for all of this. If you revoke it on the platform, the app keeps running, but BaseHive can no longer send new values.

A connection does not come along when you copy a project or open a backup as a new one, so a copy can never overwrite the variables of a live app.

If the access settings of the project only let some addresses in, remember that apps on Vercel and Netlify have no fixed address.

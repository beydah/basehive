# Updates

BaseHive tells you when a new version is out and can install it, with one click or by itself at night. Before every update it backs up all projects, and an update only counts as done when the new version reports back.

## The news

Once a day BaseHive reads the list of releases on GitHub. An administrator then sees a dot next to **Server** and, under **Server > Updates**, what is new. Nothing about your server is sent; GitHub sees its address, as with every download. `BASEHIVE_UPDATE_CHECK=off` turns this off ([where settings go](configuration.md)).

If `BASEHIVE_VERSION` fixes your installation to one version, updates are not offered. Remove the line, or set it to `latest`.

## Who installs it

A container cannot replace itself, and BaseHive gets no access to Docker, because that is access to the whole machine. It asks whoever runs the containers. Choose that once under **Server > Updates > Installed by**:

| Runs on | What you need |
| --- | --- |
| [Coolify](#coolify) | its address and a key |
| [Dokploy](#dokploy) | its address, the address of the page of your service, and a key |
| [Hostinger](#hostinger), Docker manager of a VPS | the address of the page of your VPS, the name of the project, and a key |
| [This machine](#on-your-own-machine), set up with `install.sh` | nothing; run one command once |
| [Another tool](#another-tool), such as Portainer | an address that is called |
| By hand | Nothing. You get the news and [upgrade yourself](installation.md#upgrading). |

**Check and save** tries the key out and says what is wrong with it; nothing is installed. Keys, and the address of another tool, are stored encrypted.

After that, **Test** installs the running version once more, so you find out today and not on the day of an update whether everything works. Apps may be gone for a minute. The button is only there while no newer version waits. With Dokploy, Hostinger and other tools the test shows that they accept the order; they may leave containers alone that are up to date.

### Coolify

1. Open Coolify and copy its address from the browser, for example `https://coolify.example.com`. Enter it as **Address**. BaseHive keeps only the part it needs.
2. In Coolify open **Keys & Tokens > API Tokens** (`/security/api-tokens`) and press **New Token**.
3. **Description**: any name. **Expires in**: choose **Never**. Coolify suggests 30 days, and updates stop on that day.
4. **Permissions**: choose `deploy` and take `read` away. This key can start your services again, but not read or change them.
5. Press **Create Token** and copy the key at once; Coolify shows it only this one time. Enter it in BaseHive as **Key** and press **Check and save**.

The id of the service is filled in by Coolify. If BaseHive asks for it, open the service in Coolify and paste the address of that page.

| BaseHive says | What to do |
| --- | --- |
| The API of Coolify is off | In Coolify, turn on **Settings > Advanced > API access**. |
| Coolify does not accept calls from this server | On the same page, add the address of the server to **Allowed IPs**, or leave that field empty. |
| Coolify does not know this key | Copy the whole key, with the number and the `\|` in front. If it is gone, create a new one. |
| This key may not install updates | The key has no `deploy` permission. Create a new one. |

### Dokploy

1. Copy the address of Dokploy from the browser and enter it as **Address**.
2. Open the service of BaseHive there and paste the address of that page as **Id of the service**. The id is taken from it.
3. Click your name at the bottom of the menu, then **Profile**, and create a key under **API keys**. It may have full access or only read and deploy the service of BaseHive. Copy it at once.

Keep `pull_policy: always` from [our file](../deploy/dokploy/docker-compose.yml), otherwise Dokploy starts the old image again.

### Hostinger

1. Open your VPS in hPanel and paste the address of that page as **Id of the virtual machine**. The number is taken from it.
2. Enter the name of the project as the Docker manager shows it.
3. On the [API page of hPanel](https://hpanel.hostinger.com/profile/api) press **New token**, choose how long it is valid, and copy it at once. When it runs out, updates stop until you enter a new one.

### Another tool

BaseHive calls an address with `POST`. Whatever answers there has to pull the images and start the containers again. In Portainer (Business Edition): **Stacks > your stack > Editor > Webhooks > Create a stack webhook**, then **Copy link**.

### On your own machine

Run this as the user who installed BaseHive, with the same `--dir` if you used one. It also upgrades to the latest release at once, so [make a backup](installation.md#upgrading) first:

```sh
curl -fsSL https://raw.githubusercontent.com/beydah/basehive/main/install.sh | sh -s -- --auto-update
```

It adds a small job (a systemd timer for root, otherwise a line in the crontab) that runs [`update.sh`](../update.sh) every minute. The script asks the container whether an administrator wants a new version, accepts nothing but a version number, and runs the installer of that version. `--no-auto-update` removes the job.

## By itself, at night

| Setting | What happens |
| --- | --- |
| Never | You start every update. |
| Small ones | Corrections such as 1.2.3 to 1.2.4 are installed. As soon as a version with new features is out, BaseHive waits for you, because the images of the newest release are the only ones that can be fetched. |
| All | New features too. |

Night work starts 15 minutes past the hour you choose, in the time zone you choose: first the backup, then the update. Until you save it in the panel, `BASEHIVE_BACKUP_HOUR` and `BASEHIVE_TZ` count.

An update is **not** installed by itself when

- a backup failed,
- the notes of a version contain "Before you upgrade": it wants something done by hand first.

Before 1.0 a version with new features may change the API. If other people depend on your server, "Small ones" is the better choice.

## If an update does not arrive

The panel says what the installer answered. If nothing new has started after 15 minutes, the update counts as failed and the old version goes on working, as long as its containers run. **History** lists the last 20 updates, also those made outside of BaseHive.

There is no way back to an older version other than [restoring a backup](backups.md#restoring-a-project). The backups made for the last three updates you started yourself are kept; an update at night relies on the backup of that night.

## Over the API

With an administrator session; agent keys cannot manage the server.

| Endpoint | What it does |
| --- | --- |
| `GET /admin/v1/updates` | running version, newer ones with their notes, settings, history |
| `POST /admin/v1/updates/check` | look now |
| `POST /admin/v1/updates/install` | `{"version": "1.2.4"}`: back up, then install the newest version |
| `POST /admin/v1/updates/test` | try the installer with the running version |
| `POST /admin/v1/updates/cancel` | stop waiting for the installer |
| `PUT /admin/v1/settings/updates` | `{"auto": "off", "installer": "coolify", "url": "...", "target": "...", "token": "..."}`; `auto` is `off`, `fixes` or `all` |
| `PUT /admin/v1/settings/night` | `{"hour": 3, "zone": "Europe/Berlin"}` |

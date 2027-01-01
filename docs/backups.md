# Backups

Every project is backed up every night, before it is deleted, and whenever you ask for it. A backup never overwrites anything when it is restored: it opens as a new project next to the old one.

## What is kept, and where

The nightly run starts 15 minutes past the hour set under **Server > Updates** (03:15 UTC by default, or 03:15 in your time zone if you set the server up in the browser). For each project the last 7 nightly backups stay (`BASEHIVE_BACKUP_KEEP`), plus one per week for about four weeks before that. Backups made by hand or before a deletion stay as long as the project exists, and of those made before an [update](updates.md) the last three. When a deleted project leaves the trash for good (after 7 days, `BASEHIVE_TRASH_DAYS`), its backups on this server go with it; copies in a bucket stay.

Backups live in the Docker volume `basehive_data`:

| Path in the container | Content |
| --- | --- |
| `/data/projects/<id>/backups/<backup>/basehive.dump` | the whole database of the project (`pg_dump`, custom format), with a checksum next to it |
| `.../storage.tar.gz` | the uploaded files |
| `.../extras.json`, `.../project.json` | installed extensions; name and address of the project |
| `/data/control-backups/` | nightly dump of the project list, the team, the settings and the activity log; the last 14 are kept |

A project backup holds tables, policies, functions, app users with their passwords, API keys, scheduled jobs, webhooks and files. It does **not** hold what belongs to the server: the sign-in and AI settings and the limits of the project, the team and agent keys.

Back up by hand on the page **Database > Backups** of the project, or through the API:

```sh
curl -X POST https://db.example.com/admin/v1/projects/shop/backups \
  -H "Authorization: Bearer $BASEHIVE_AGENT_KEY"
```

**These backups are on the same server as the data.** Set up copies outside the server, or download a full backup (.tar) from time to time.

## Copies outside the server

BaseHive can send every finished backup to a bucket that speaks the S3 protocol: AWS S3, Cloudflare R2, Backblaze B2, Hetzner, MinIO and others. Set it up under **Server > Off-site backups**. You need a bucket and a key that may read, write, list and delete in it. On AWS that is:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    { "Effect": "Allow", "Action": "s3:ListBucket", "Resource": "arn:aws:s3:::my-backups" },
    {
      "Effect": "Allow",
      "Action": ["s3:PutObject", "s3:GetObject", "s3:DeleteObject", "s3:AbortMultipartUpload"],
      "Resource": "arn:aws:s3:::my-backups/*"
    }
  ]
}
```

The page shows these steps too, with a button that opens the right place at the provider:

| Provider | Bucket | Key | Address |
| --- | --- | --- | --- |
| AWS S3 | [S3](https://console.aws.amazon.com/s3/) > **Create bucket** | **IAM > Users**: a user with the policy above, then **Security credentials > Create access key** | `https://s3.<region>.amazonaws.com` |
| Cloudflare R2 | **R2 > Create bucket** | **API Tokens > Manage > Create Account API token**, **Object Read & Write**, only for this bucket | on the page that shows the keys; the region is `auto` |
| Backblaze B2 | [Buckets](https://secure.backblaze.com/b2_buckets.htm) > **Create a Bucket**, private | **Application Keys > Add a New Application Key**, for this bucket, **Read and Write**. `keyID` is the access key, `applicationKey` the secret key | "Endpoint" of the bucket, such as `https://s3.eu-central-003.backblazeb2.com` |
| Hetzner | your project > **Object Storage** | the same project > **Security > S3 Credentials > Generate credentials** | `https://<location>.your-objectstorage.com` |

Secret keys are shown only once, so copy them at once.

When you save, a small test file is written, read, listed and deleted. If one of these fails, nothing is saved and you see the reason.

- Copies are sent right after a backup. What failed is tried again every hour, for backups of the last 14 days. The state is shown on the same page.
- **Encryption** is on by default (AES-256-GCM). The key is derived from `BASEHIVE_SECRET`, so an encrypted copy can only be opened with the secret of the server that made it. Keep the secret in another place than the bucket.
- Nightly copies, and those of the control database, are deleted from the bucket after 30 days (you can change this), but never the newest three. Copies made by hand or before a deletion stay until you delete them.
- Objects are named `<folder>/projects/<address>-<id>/<backup>.tar.enc` and `<folder>/control/<time>.dump.enc`, without `.enc` if encryption is off.

To look into an encrypted copy without restoring it, download it and decrypt it with the secret of this server:

```sh
docker compose exec -T basehive basehive decrypt < 20270115T031500.dump.enc > control.dump
```

The files are ordinary `pg_dump` and `tar` files then, so your data can be read without BaseHive too.

The key of the bucket can delete copies. If you want protection against somebody who takes over the server, turn on versioning or object lock at your storage provider.

## Restoring a project

1. **Database > Backups**, choose a backup, **Restore as a new project**.
2. Check the data in the new project. Scheduled jobs and webhooks are off there.
3. If it is right, open the original project, **Project settings > General > Swap addresses**, and pick the restored one. Apps now reach the restored data at the old address; the damaged project keeps running at the address of the restored one.

The sign-in and AI settings, the team, the agent keys, [connected apps](connected-apps.md) and all project settings stay with the address. Messages in [queues](queues.md) come back as they were at the time of the backup: look at them before you swap, so that nothing is done twice. If only one of the two projects had its own access setting, both have it afterwards, so that nothing opens up by accident. API keys belong to the data: the live address accepts the keys that existed when the backup was made.

The same through the API. The agent key must work in all projects and have the permissions `projects`, `backup`, `users` and `keys`:

```sh
curl -X POST https://db.example.com/admin/v1/projects \
  -H "Authorization: Bearer $BASEHIVE_AGENT_KEY" \
  -d '{"name": "Shop restored", "ref": "shop-restored",
       "source": {"kind": "backup", "project": "shop", "backup": "20270115T031500-nightly"}}'
```

### From the bucket

**Server > Off-site backups > Show copies**, then **Open as a new project**. This works on any BaseHive server that uses the same bucket. If the copy was made by another server, tick the box and enter the `BASEHIVE_SECRET` of that server; it is used once and not stored.

### From a downloaded file

Unpack the `.tar` below `/data/projects`, in a folder with any name:

```sh
docker compose exec -T basehive sh -c \
  'mkdir -p /data/projects/from-file/backups && tar -x -C /data/projects/from-file/backups' < shop-backup.tar
```

Then choose **New project > From a backup > Backups found on disk**.

### If the database volume is lost

As long as `basehive_data` exists, nothing else is needed:

1. Start BaseHive with an empty database volume and the same `.env`.
2. **New project > From a backup > Backups found on disk** lists what it finds. Open the newest backup of each project at its old address.
3. Enter the sign-in and AI settings again, invite the team again and create new agent keys.

After a restore from the bucket, from a file or from the disk, delete the webhooks and add them again: the new project cannot read their signing keys. The same is true for copies of a project.

## Moving to another server

**With the bucket.** Install BaseHive on the new server, enter the same bucket, and open the newest copy of each project. Enter the sign-in settings and invite the team again. This also works between x86 and ARM.

**With the volumes.** This moves everything, including the team and all settings. Both servers need the same processor type. On the old server:

```sh
cd ~/basehive
docker compose stop
docker run --rm -v basehive_pg:/pg -v basehive_data:/data -v "$PWD":/backup alpine \
  tar -czf /backup/basehive-volumes.tar.gz /pg /data
```

Copy the folder `~/basehive`, including the hidden file `.env`, to the new server. There:

```sh
cd ~/basehive
docker compose create
docker run --rm -v basehive_pg:/pg -v basehive_data:/data -v "$PWD":/backup alpine \
  tar -xzf /backup/basehive-volumes.tar.gz -C /
docker compose up -d
```

A one-click installation has no `.env`, but a third volume: add `-v basehive_secret:/secret` to both commands and `/secret` to the end of the first one. If your provider gave the project another name, `docker volume ls` shows how the three volumes are really called. Check that before you start, because Docker makes an empty volume for a name it does not know.

Point the domain at the new server, and delete the archive when everything works: it holds all data unencrypted.

## What `BASEHIVE_SECRET` protects

Everything below is derived from this one value. `install.sh` keeps it in `.env` and nowhere else; Coolify and Dokploy keep it with their environment variables. A [one-click installation](installation.md#one-click) has it in the volume `secret`; print it once and store it in a safe place:

```sh
docker compose exec basehive-db cat /run/basehive/secret
```

| Derived | If the secret changes |
| --- | --- |
| Passwords of the database roles | renewed when both containers restart; nothing to do |
| Signing keys of app sessions | access tokens stop working at once; apps get a new one with their refresh token |
| Encryption of off-site copies | older copies need the old secret |
| Encryption of stored credentials: key of the bucket, keys of AI providers, email password, client secrets of Google and GitHub | enter them again |
| Encryption of the key for updates and the access tokens of connected apps | enter the key again; connect the apps again |
| Encryption of webhook signing keys | delete the webhooks and add them again |
| Encryption of the second sign-in step | use a recovery code, or [reset it](#lost-phone) |

No data is lost when the secret changes. To change it, edit `.env` and run `docker compose up -d`.

A new secret ends the panel sessions of the root administrator, but **not** those of team members (up to 12 hours), and apps keep their refresh tokens. If the secret has leaked, also end the sessions of the users concerned, and replace API keys and agent keys.

## Lost phone

If the authenticator app and the recovery codes are both gone, turn off the second step on the server:

```sh
cd ~/basehive
docker compose exec basehive basehive reset-2fa admin
```

Use the root user name, or the email address of a team member. The password stays the same. For a team member, an administrator can also do it through the API: `DELETE /admin/v1/members/<id>/second-factor`.

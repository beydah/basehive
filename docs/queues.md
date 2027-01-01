# Queues and jobs

Three ways to do something later or elsewhere:

| You want to | Use |
| --- | --- |
| hand work to a program of yours that may be busy or away | a [queue](#queues) |
| run SQL at a certain time | a [scheduled job](#scheduled-jobs) |
| tell another service that a row has changed | a [webhook](#webhooks) |

## Queues

A queue keeps messages until somebody has finished them. Two workers never get the same message at the same time, and a message is not lost when a worker crashes. The commands are those of Supabase Queues (pgmq); pgmq itself is not installed.

Create a queue on **Database > Queues** or with SQL:

```sql
select pgmq.create('emails');
```

Add and process messages on your server, where `server` is a client with the [secret key](api.md#keys):

```js
const queue = server.schema("pgmq_public");

await queue.rpc("send", { queue_name: "emails", message: { to: "ada@example.com" } });

// Take up to 10 messages and hide them from others for 30 seconds
const { data: messages } = await queue.rpc("read", { queue_name: "emails", sleep_seconds: 30, n: 10 });
for (const m of messages) {
  console.log("sending to", m.message.to); // do the work here
  await queue.rpc("delete", { queue_name: "emails", message_id: m.msg_id });
}
```

If the worker stops before `delete`, the message comes back after 30 seconds. `read_ct` says how often it was taken: when the number gets high, archive the message and look at it later. Archived messages are kept until the queue is deleted.

| Function in `pgmq_public` | Arguments |
| --- | --- |
| `send` | `queue_name`, `message`, `sleep_seconds` (wait before it can be read) |
| `send_batch` | `queue_name`, `messages`, `sleep_seconds` |
| `read` | `queue_name`, `sleep_seconds`, `n` |
| `pop` | `queue_name`: takes one and deletes it at once |
| `archive`, `delete` | `queue_name`, `message_id` |

Only the secret key can read. A queue can be opened so that signed-in users may add messages; they can never read them.

In SQL the functions are in `pgmq`: `create`, `drop_queue`, `list_queues`, `send`, `send_batch`, `read`, `pop`, `archive`, `delete`, `set_vt`, `purge_queue`, `metrics`. From a trigger, for example:

```sql
create table orders (id bigint generated always as identity primary key, email text not null);
create function order_mail() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  perform pgmq.send('emails', jsonb_build_object('to', new.email, 'order', new.id));
  return new;
end $$;
create trigger order_mail after insert on orders for each row execute function order_mail();
```

A message can have 1 MB and a batch 1,000 messages. Partitioned and unlogged queues, and reading with a wait (`read_with_poll`), do not exist here.

## Scheduled jobs

On **Database > Scheduled jobs**, or in SQL with the commands of pg_cron:

```sql
select cron.schedule('clean up', '0 3 * * *', $$delete from orders where id < 0$$);
```

Times set in SQL are UTC; on the page you can choose a time zone. The page shows the last runs with their results. Intervals such as `30 seconds` work too.

## Webhooks

On **Database > Webhooks** you choose a table, the events and an address. Every request is signed. If the answer is not 2xx, it is sent again after 30 seconds, 2 minutes, 10 minutes, 1 hour and 6 hours. How to check the signature is in the [management API](../internal/app/guide.md#webhook-signature).

Addresses in private networks are refused unless the server allows them with [`BASEHIVE_ALLOW_PRIVATE_HOSTS`](configuration.md#access).

## In a copy of a project

Jobs, webhooks and the automatic vectors are off in a copy, and its queues are empty, so that a test never sends a real email. You can turn jobs and webhooks on in the settings of the copy; for vectors, set the provider again. A project opened from a backup does have the messages of that time.

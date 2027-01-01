# Benchmarks

Numbers from one development computer. Yours will differ; the script is included so that you can measure your own server.

## Method

- Computer: 16 processor threads, Windows 11 with Docker Desktop, 6.7 GB of memory for Docker. The program that creates the load runs on the same computer and competes for the processor.
- Memory limits as in `docker-compose.yml`: app 640 MB, database 1920 MB.
- Server with 6 projects. The table has 20,000 rows, a row policy on the owner column and an index on it.
- Every line runs for 6 seconds. The tables show the median of three runs; single runs were up to 40 percent slower and 30 percent faster. All requests carry a signed-in user, so row level security applies.
- Script: [`tests/benchmark.mjs`](../tests/benchmark.mjs).

```sh
cd tests
node benchmark.mjs 6        # seconds per line
docker stats --no-stream    # memory of the containers
```

See [development.md](development.md) for how to start a server to measure. Memory with all projects asleep is read when no request has arrived for longer than `BASEHIVE_IDLE_MINUTES`.

The tables were measured with version 0.1.0. Side by side on the same computer, 0.2.0 stayed within the noise: five alternating rounds, and nearly the same processor time for each request.

## Requests

| Request | Concurrent | Requests per second | Median | 95th percentile |
| --- | --- | --- | --- | --- |
| List of 20 rows, with row level security | 20 | 1,950 | 9.8 ms | 14 ms |
| Same list | 100 | 2,060 | 47 ms | 59 ms |
| Insert one row | 20 | 1,490 | 11 ms | 21 ms |
| Check a session (`/auth/v1/user`) | 20 | 1,890 | 9.6 ms | 16 ms |

## Memory

| State | App | Database |
| --- | --- | --- |
| 6 projects, all asleep | 20 MB | 140 MB |
| 6 projects, all awake | 19 MB | 196 MB |
| After the load above, with 100 realtime connections | 35 MB | 251 MB |

## Projects

| What | Time |
| --- | --- |
| Create an empty project | 0.4 to 0.7 s |
| First request to a sleeping project, extra time | 0.06 to 0.08 s |

## Reading the numbers

- The list and the insert are complete requests: checking the key and the token, building the SQL, running it as the role of the user, and creating JSON.
- Over the internet the network usually takes longer than the server. Compare with `/health`, which only measures the way to the server and back.

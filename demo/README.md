# Website

The browser demo of the panel and, below `docs/`, the documentation. GitHub Pages serves both; a push to `main` publishes them.

## Documentation

`docs.mjs` turns the files of `../docs`, the guide for agents, `SECURITY.md` and `CHANGELOG.md` into pages; `docs/` holds their style and script. The menu comes from the tables in [docs/README.md](../docs/README.md). A link or a heading that does not exist stops the build. Write in the Markdown files only; they stay readable on GitHub.

## Browser demo

The real panel with sample data, as static files for GitHub Pages. `demo.js` answers every request in the browser; there is no server behind it.
`demo-rows.js` reads and changes rows and runs simple SELECTs, `demo-schema.js` applies the structure changes that the panel sends, `demo-reports.js` derives advice, comparison and types. All of it stays in memory until the page is reloaded.
`node demo/build.mjs` builds the documentation and copies the panel from `internal/app/panel` to `demo/dist` (Node 24, no packages). Serve that folder from any web server or path.
`node demo/record.mjs` fills `data/` again after a change to the panel or `sample.mjs`. It needs a local BaseHive (address in `BASEHIVE_URL`, administrator in `../.env`), creates `demo-shop`, `demo-shop-test` and `demo-empty` there and deletes them at the end.
Documents, memory and queues work in the demo too (`demo-ai.js`, `demo-ai-data.js`). Search by meaning is imitated with groups of similar words; nothing is sent to a provider.

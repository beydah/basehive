# Contributing

Thank you for helping. Bug reports, translations, documentation and code are all welcome.

- **Bugs:** open an issue with the version, what you did and what happened. Remove passwords, keys and personal data from logs first.
- **Security problems:** not in an issue, please; see [SECURITY.md](SECURITY.md).
- **Larger changes:** open an issue before you write the code, so that we can agree on the direction. BaseHive stays small on purpose, and some features will not be added.

## Pull requests

1. Start a local server and run the tests as described in [docs/development.md](docs/development.md).
2. Keep one topic per pull request.
3. Add a test for a new behavior or a fixed bug.
4. Update the documents if something changes for users, and add a line to `CHANGELOG.md` under "Unreleased".
5. Texts in the panel need an entry in every language file; the tests tell you which ones are missing. If you do not speak a language, say so in the pull request.
6. BaseHive has [five dependencies](docs/architecture.md#five-dependencies) and stays there. A sixth one has to replace another or be worth a long discussion first.

Compatibility matters: a request that works with the Supabase client should give the same answer here. If you change the data API, please also run the comparison with PostgREST.

By sending a contribution you agree that it is published under the [MIT license](LICENSE).

Please also read the [code of conduct](CODE_OF_CONDUCT.md).

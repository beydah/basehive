# Memory for agents

An AI agent forgets everything when its conversation ends. BaseHive gives it a place to keep what matters: rules, preferences, facts, events and summaries. The next conversation starts with them, also in another tool.

A memory belongs to a **person** in one project, not to an agent. If you use one agent for writing and another for code, both know that you like short answers, as long as they are connected to the same project. You can read, correct and delete all of it.

![The page Memory: each entry with its kind, the agent that wrote it and when it was last used](images/memory.png)

## Connect an agent

1. Create an agent key on **API & connect > Agents and MCP** with the permission **Memory**. Everybody on the team can do this for themselves, also with the role *viewer*.
2. Add the server to your tool, for example `claude mcp add --transport http basehive https://db.example.com/mcp/<project> --header "Authorization: Bearer bh_agent_..."`.
3. Add one line to the instructions of your agent, for example in `AGENTS.md`:

   ```text
   At the start of a task call recall with what it is about. When I tell you something that will still matter next week, call remember.
   ```

| Tool | What it does |
| --- | --- |
| `recall` | Returns the rules (up to 30, the most important first), and the memories that fit the question by words and by meaning |
| `remember` | Stores one sentence with its kind, and who said it |
| `forget` | Deletes a memory with its older versions, for good |

Search by meaning needs a provider, as for [documents](documents.md#set-it-up). Without one, `recall` compares words.

## What is stored

| Field | Meaning |
| --- | --- |
| `kind` | `rule` (always follow it; comes with every `recall`), `preference`, `fact`, `event`, `summary` |
| `topic` | A new memory with the same topic and kind replaces the old one, which stays as history |
| `said_by` | `person`, `agent` (it concluded this by itself) or `document` |
| `importance` | 1 to 5 |
| `expires_in_days` | For things that stop being true |

Some rules keep the memory clean:

- **What a person said wins.** An agent cannot replace it with its own conclusion, or with something it read, about the same topic; it is told to ask. Who said it is what the agent reports, so a careless agent can still get this wrong.
- **The same sentence is stored once.**
- **Forgotten means forgotten.** Only a keyed fingerprint stays, so that no agent learns the same sentence by itself again.
- **No secrets.** Passwords, keys and card numbers are refused when they can be recognized.
- Events become less important with time; rules and facts do not.

## Your own memory

The page **Memory > Mine** shows everything your agents remember about you, which agent stored it, and when it was last used. Correct it, confirm what an agent concluded, or delete it. **Try it** shows what an agent would get for a question. The page also lists who has looked at your memory.

## Review in a team

Companies want to know what the agents of their people work with, and to find wrong or sensitive entries. Whoever may do this sees two more tabs:

- **Analysis**: how much is remembered, by whom, by which agent and about what. It finds duplicates, possible contradictions, sensitive-looking entries, conclusions nobody confirmed, and memories nobody uses.
- **Everyone's memory**: the entries themselves, by person, agent and kind. A reviewer can correct, confirm and delete them, or share one with the whole team.

How it is limited:

- The permission is off for everybody except the root administrator. An administrator switches it on for a person on the **Team** page. Agents never get it.
- Every look is written to the activity log, and members of the team see on their own page who looked. Users of your app have no such page; tell them yourself.
- The records are closed to the SQL editor, to all API keys and to other project roles. A backup contains them, so downloading one needs the same permission.

> **Tell your people.** In many countries employees must be informed, and sometimes agree, before somebody reads what their tools recorded about them. Write down who looks at it, for what, and how long entries are kept. This page is not legal advice.

Whoever can use Docker on the server can read everything, as with any database.

## For the users of your app

Your app can keep a memory for its own users, for example for a shopping assistant. From your server, where `server` is a client with the [secret key](api.md#keys):

```js
await server.functions.invoke("remember", {
  body: { user: userId, content: "Wears size M", kind: "fact", topic: "size", said_by: "person", agent: "Shop assistant" },
});
const { data } = await server.functions.invoke("recall", { body: { user: userId, query: "Which size fits?" } });
// { rules: [], memories: [{ content: "Wears size M", … }], mode: "both" }
```

Without `user` the memory belongs to the app itself and is returned together with that of each user.

Signed-in users can call `remember`, `recall` and `forget` directly, for themselves only, once you switch this on in **Project settings > AI**. They can keep 500 entries; members of the team 5,000. When a user is deleted, their memory goes too.

## Good to know

- A copy of a project starts with an empty memory.
- Memories are notes, not orders. Except for rules, tell your agent to treat them as information that may be out of date, in particular when `said_by` is `agent` or `document`.
- Fewer and better entries work best. Have your agents store what will matter next week, not a log of everything they did.

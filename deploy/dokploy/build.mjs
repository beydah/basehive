// Writes import.txt, the text for "Import" in Dokploy: node deploy/dokploy/build.mjs
import { readFileSync, writeFileSync } from "node:fs";
const read = (f) => readFileSync(new URL(f, import.meta.url), "utf8").replaceAll("\r\n", "\n");
export const importText = () =>
  Buffer.from(JSON.stringify({ compose: read("docker-compose.yml"), config: read("template.toml") })).toString(
    "base64",
  ) + "\n";
if (process.argv[1]?.endsWith("build.mjs")) writeFileSync(new URL("import.txt", import.meta.url), importText());

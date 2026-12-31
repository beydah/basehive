// Languages of the panel. The English sentence is the key; i18n/<lang>.json holds the translations.
// Text from the server is always English; i18n/<lang>.server.json translates what the panel shows of it.
export const LANGUAGES = ["en", "tr"];

const read = () => {
  try {
    return localStorage.getItem("basehive.lang");
  } catch {
    return null;
  }
};
/** The saved choice, else the first language of the browser we know, else English. */
export const lang =
  [read(), ...navigator.languages.map((x) => x.split("-")[0])].find((x) => LANGUAGES.includes(x)) ?? "en";
/** Used for numbers, dates and sorting; English follows the regional variant of the browser. */
export const locale = lang === "en" ? (navigator.languages.find((x) => x.startsWith("en-")) ?? "en") : lang;
export const languageName = (x) => {
  const n = new Intl.DisplayNames([x], { type: "language" }).of(x);
  return n[0].toLocaleUpperCase(x) + n.slice(1);
};
/** Every text is built when a module loads, so switching the language reloads the page. */
export function setLanguage(x) {
  try {
    localStorage.setItem("basehive.lang", x);
  } catch {
    /* private window: the choice lasts until the page closes */
  }
  location.reload();
}

const load = async (name) => {
  const r = await fetch(new URL(`./i18n/${lang}${name}.json`, import.meta.url));
  if (!r.ok) throw new Error(`dictionary ${lang}${name}: ${r.status}`);
  return r.json();
};
const [words, serverWords] = lang === "en" ? [{}, {}] : await Promise.all([load(""), load(".server")]);
document.documentElement.lang = lang;

const plural = new Intl.PluralRules(locale);
const number = new Intl.NumberFormat(locale);
/** {0} is an argument, {0|row|rows} picks the form for the number in argument 0. */
const fill = (text, a) =>
  text.replace(/\{(\d)(?:\|([^|}]*)\|([^}]*))?\}/g, (_, i, one, other) => {
    const v = a[i];
    if (one !== undefined) return plural.select(Number(v)) === "one" ? one : other;
    return typeof v === "number" ? number.format(v) : String(v ?? "");
  });
export const msg = (text, ...a) => fill(words[text] ?? text, a);

let patterns;
/** Translates a sentence from the server; unknown text (for example from Postgres) stays as it is. */
export function serverText(text) {
  if (!text || lang === "en" || typeof text !== "string") return text;
  if (serverWords[text]) return serverWords[text];
  patterns ??= Object.entries(serverWords)
    .filter(([k]) => /\{\d\}/.test(k))
    .sort((a, b) => b[0].length - a[0].length)
    .map(([k, v]) => [
      new RegExp(
        "^" +
          k
            .split(/\{\d\}/)
            .map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
            .join("([^]*?)") +
          "$",
      ),
      v,
    ]);
  for (const [re, v] of patterns) {
    const m = text.match(re);
    if (m)
      return fill(
        v,
        m.slice(1).map((x) => (x.includes(" ") ? serverText(x) : x)), // a sentence inside a sentence, never a single name
      );
  }
  return text;
}

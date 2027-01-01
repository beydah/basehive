// Search, theme, menu and copy buttons of the documentation. Every page can be read without this file.
const $ = (q, e = document) => e.querySelector(q),
  make = (tag, o, ...children) => {
    const e = Object.assign(document.createElement(tag), o);
    e.append(...children);
    return e;
  };
document.documentElement.classList.add("js");

// ---- theme: the same choice as in the panel ----
$(".theme-button").addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  try {
    localStorage.setItem("basehive.theme", next);
  } catch {
    /* not available in private mode */
  }
});

// ---- menu on a phone ----
const menu = $("#menu"),
  menuButton = $(".menu-button");
menuButton.addEventListener("click", () => {
  const open = menu.classList.toggle("open");
  menuButton.setAttribute("aria-expanded", String(open));
  if (open) scrollTo(0, 0); // it stands above the text
});
$("[aria-current]", menu)?.scrollIntoView({ block: "nearest" });

// ---- copy buttons ----
for (const box of document.querySelectorAll(".code-field")) {
  const b = make("button", { type: "button", className: "btn small copy", textContent: "Copy" });
  b.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText($("code", box).textContent);
      b.textContent = "Copied";
    } catch {
      b.textContent = "Select it by hand";
    }
    setTimeout(() => (b.textContent = "Copy"), 1600);
  });
  box.append(b);
}

// ---- the section being read ----
const parts = [...document.querySelectorAll("aside a")];
if (parts.length) {
  const heads = parts.map((a) => document.getElementById(decodeURIComponent(a.hash.slice(1)))),
    mark = () => {
      const end = innerHeight + scrollY >= document.documentElement.scrollHeight - 4,
        at = end ? heads.length - 1 : heads.findLastIndex((x) => x.getBoundingClientRect().top < 120);
      parts.forEach((a, i) => (i === at ? a.setAttribute("aria-current", "true") : a.removeAttribute("aria-current")));
    };
  addEventListener("scroll", mark, { passive: true });
  mark();
}

// ---- search ----
const input = $("#q"),
  found = $("#found");
let index,
  chosen = 0;
const fold = (s) => s.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
const load = () =>
  (index ??= fetch(new URL("docs.json", import.meta.url))
    .then((r) => r.json())
    .then((l) =>
      l.map((x) => ({
        ...x,
        names: fold(x.title + " " + x.head),
        all: fold(x.title + " " + x.head + " " + x.text),
      })),
    ));
const choose = (i) => {
  const l = [...found.querySelectorAll("a")];
  if (!l.length) return;
  chosen = (i + l.length) % l.length;
  l.forEach((a, n) => a.setAttribute("aria-selected", String(n === chosen)));
  l[chosen].scrollIntoView({ block: "nearest" });
  input.setAttribute("aria-activedescendant", l[chosen].id);
};
const close = () => {
  found.hidden = true;
  input.setAttribute("aria-expanded", "false");
  input.removeAttribute("aria-activedescendant");
};
async function search() {
  const words = fold(input.value).split(/\s+/).filter(Boolean);
  if (!words.length) return close();
  const typed = input.value,
    list = await load();
  if (typed !== input.value) return; // typed on in the meantime
  const score = (x) =>
    words.reduce((n, w) => n + (x.names.includes(w) ? 10 : 0) + (fold(x.head).startsWith(w) ? 5 : 0), 0);
  const hits = list
    .filter((x) => words.every((w) => x.all.includes(w)))
    .map((x) => [score(x), x])
    .sort((a, b) => b[0] - a[0])
    .slice(0, 12);
  found.replaceChildren(
    ...(hits.length
      ? hits.map(([, x], i) => {
          const hit = fold(x.text).indexOf(words[0]) - 30,
            at = hit > 0 ? x.text.indexOf(" ", hit) + 1 : 0;
          return make(
            "a",
            { href: `${x.page}.html${x.part ? "#" + x.part : ""}`, id: `hit-${i}`, role: "option" },
            x.part ? `${x.title} › ${x.head}` : x.title,
            make("small", { textContent: (at ? "… " : "") + x.text.slice(at, at + 110) }),
          );
        })
      : [make("p", { className: "mute", textContent: "Nothing found. Try another word." })]),
  );
  found.hidden = false;
  input.setAttribute("aria-expanded", "true");
  choose(0);
}
input.addEventListener("focus", load, { once: true });
input.addEventListener("input", search);
input.addEventListener("keydown", (e) => {
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    choose(chosen + (e.key === "ArrowDown" ? 1 : -1));
  } else if (e.key === "Escape") close();
});
$(".find").addEventListener("submit", (e) => {
  e.preventDefault();
  found.hidden || found.querySelectorAll("a")[chosen]?.click();
});
found.addEventListener("click", close);
addEventListener("click", (e) => $(".find").contains(e.target) || close());
addEventListener("keydown", (e) => {
  const typing = e.target.matches("input, textarea");
  if ((e.key === "/" && !typing) || (e.key.toLowerCase() === "k" && (e.ctrlKey || e.metaKey))) {
    e.preventDefault();
    input.focus();
  }
});

// Paste into the console of an open panel: visits every page and lists script errors, overflowing or cut-off elements and slow pages.
// walk("#/p/<project>")
window.walk = async (P) => {
  const pages =
    `/ /tables/products /tables/orders /sql /database/diagram /database/tables /database/functions /database/triggers
    /database/enums /database/indexes /database/extensions /database/policies /database/jobs /database/webhooks /database/queues
    /database/migrations /database/compare /database/backups /users /storage /realtime /documents /memory /memory/analysis
    /memory/everyone /advisor/security /advisor/performance /advisor/queries /advisor/connections /logs /api/app /api/agent /api/keys /api/tables /api/types /api/guide /settings/general /settings/signin
    /settings/ai /settings/limits /settings/access /settings/members /settings/activity`
      .split(/\s+/)
      .map((x) => P + x);
  const found = [],
    errors = [],
    before = console.error,
    wait = (ms) => new Promise((f) => setTimeout(f, ms));
  console.error = (...a) =>
    errors.push(
      a
        .map((x) => x?.stack ?? String(x))
        .join(" ")
        .slice(0, 240),
    );
  for (const page of ["#/projects", "#/team", "#/agents", "#/server", "#/activity", ...pages]) {
    errors.length = 0;
    location.hash = page;
    const start = performance.now();
    do await wait(60);
    while (
      performance.now() - start < 6000 &&
      (document.querySelector(".content .loading") || performance.now() - start < 160)
    );
    const ms = Math.round(performance.now() - start),
      content = document.querySelector(".content");
    await wait(120);
    const scrolls = ".scroll-x, .grid, .diagram, pre, .log-list, [role=grid], .side, .rail, .one-row, .truncate, .tabs";
    const wide = [...document.querySelectorAll("#root *")].filter((e) => {
      const b = e.getBoundingClientRect();
      return b.width && b.right > innerWidth + 2 && !e.closest(scrolls);
    });
    const cut = [...content.querySelectorAll("button, h1, h2, h3, .badge, .btn")].filter(
      (e) => e.clientWidth && e.scrollWidth > e.clientWidth + 2 && !e.classList.contains("truncate"),
    );
    const name = (e) => `${e.tagName}.${e.className} "${e.textContent.slice(0, 30)}"`;
    const problems = [
      ...errors,
      ...wide.slice(0, 2).map((e) => "too wide: " + name(e)),
      ...cut.slice(0, 2).map((e) => "cut off: " + name(e)),
      ms > 1500 && `slow: ${ms} ms`,
      /undefined|\[object|NaN/.test(content.innerText) && !page.endsWith("/types") && "undefined in the text",
      content.innerText.length < 20 && "empty page",
    ].filter(Boolean);
    if (problems.length) found.push([page.replace(P, "~"), ...problems]);
  }
  console.error = before;
  return { pages: pages.length + 5, width: innerWidth, language: document.documentElement.lang, found };
};

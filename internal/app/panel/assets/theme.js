// Runs before the page is drawn so that the theme does not flash.
document.documentElement.dataset.theme = (() => {
  try {
    return localStorage.getItem("basehive.theme") || "dark";
  } catch {
    return "dark";
  }
})();

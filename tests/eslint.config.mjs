// Mistakes that a formatter does not see: unknown names, unused code, wrong comparisons. No plugins, nothing to install:
//   npx eslint@10 -c tests/eslint.config.mjs internal/app/panel/assets tests demo/*.*js demo/docs/*.js   (from the root of the repository)
const names = (s) => Object.fromEntries(s.split(/\s+/).map((x) => [x, "readonly"]));
const browser =
  "CSSStyleSheet DOMParser DOMRect DecompressionStream Event IntersectionObserver MutationObserver Node ResizeObserver addEventListener document getComputedStyle history innerHeight innerWidth localStorage location matchMedia navigator removeEventListener requestAnimationFrame scrollTo scrollY sessionStorage window";
const both =
  "AbortController AbortSignal Blob Buffer File FormData Headers Response TextDecoder TextEncoder URL URLSearchParams WebSocket clearInterval clearTimeout console crypto fetch performance queueMicrotask setInterval setTimeout structuredClone";
const rules = Object.fromEntries(
  `constructor-super for-direction getter-return no-async-promise-executor no-class-assign no-compare-neg-zero
  no-const-assign no-constant-binary-expression no-debugger no-delete-var no-dupe-args no-dupe-class-members no-dupe-else-if
  no-dupe-keys no-duplicate-case no-empty-character-class no-empty-pattern no-ex-assign no-func-assign no-global-assign
  no-import-assign no-invalid-regexp no-loss-of-precision no-misleading-character-class no-new-native-nonconstructor
  no-obj-calls no-redeclare no-self-assign no-setter-return no-shadow-restricted-names no-sparse-arrays no-this-before-super
  no-undef no-unreachable no-unsafe-finally no-unsafe-negation no-unsafe-optional-chaining no-unused-labels
  no-useless-backreference no-var require-yield use-isnan valid-typeof`
    .split(/\s+/)
    .map((x) => [x, "error"]),
);
rules["no-unused-vars"] = ["error", { args: "after-used", caughtErrors: "none", ignoreRestSiblings: true }];
rules["no-use-before-define"] = ["error", { functions: false, classes: false, variables: false }];

export default [
  { rules, linterOptions: { reportUnusedDisableDirectives: "error" } },
  {
    files: ["internal/**/*.js", "tests/**/*.js", "demo/**/*.js"],
    languageOptions: { globals: names(`${both} ${browser}`) },
  },
  { files: ["tests/**/*.mjs", "demo/*.mjs"], languageOptions: { globals: names(`${both} process`) } },
];

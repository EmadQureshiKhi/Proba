import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["**/node_modules/**", "**/dist/**", ".data/**", ".claude/**", "**/e2e/screenshots/**", "coverage/**", "tools/.venv/**", "internal/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: { ecmaVersion: 2023, sourceType: "module" },
    rules: {
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrors: "none" }],
      "@typescript-eslint/no-explicit-any": "error",
      "no-console": "off",
      "no-constant-condition": ["error", { checkLoops: false }],
      "no-irregular-whitespace": "error",
    },
  },
  {
    // The sample app is plain JavaScript for Node, so nothing else tells the linter what Node has.
    files: ["examples/**/*.mjs"],
    languageOptions: { globals: { process: "readonly", console: "readonly", fetch: "readonly", URL: "readonly", AbortSignal: "readonly", setTimeout: "readonly" } },
  },
  {
    files: ["apps/web/public/sw.js"],
    languageOptions: { globals: { self: "readonly" } },
  },
  {
    // No em dash anywhere in source: project writing rule.
    files: ["**/*.{ts,tsx}"],
    rules: { "no-restricted-syntax": ["error", { selector: "Literal[value=/—/]", message: "Do not use the em dash; use a plain dash." }, { selector: "TemplateElement[value.raw=/—/]", message: "Do not use the em dash; use a plain dash." }] },
  },
);

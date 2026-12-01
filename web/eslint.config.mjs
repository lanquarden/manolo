// ESLint flat config, the shape `create-next-app` generates for Next 16. `eslint-config-next` ships flat configs, so
// there is no FlatCompat bridge and no `next lint` (Next removed that command).
import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTypeScript from "eslint-config-next/typescript";

export default defineConfig([
  ...nextVitals,
  ...nextTypeScript,
  // Build output and generated types are not source. `out/` is the static export the relay serves.
  globalIgnores([".next/**", "out/**", "next-env.d.ts", "node_modules/**"]),
]);

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, "..", "..");
const outfile = path.join(
  repoRoot,
  ".claude",
  "skills",
  "dreamwiki",
  "dist",
  "dreamwiki-core.mjs",
);

await fs.mkdir(path.dirname(outfile), { recursive: true });

await build({
  entryPoints: [path.join(__dirname, "src", "skill-cli.ts")],
  outfile,
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node20",
  banner: {
    js: [
      "#!/usr/bin/env node",
      "import { createRequire } from 'node:module';",
      "const require = createRequire(import.meta.url);",
    ].join("\n"),
  },
  logLevel: "info",
  packages: "bundle",
  sourcemap: false,
  legalComments: "none",
});

await fs.chmod(outfile, 0o755);

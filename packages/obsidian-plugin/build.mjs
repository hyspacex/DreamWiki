import esbuild from "esbuild";
import { readFileSync, cpSync } from "fs";

const prod = process.argv.includes("--production");

await esbuild.build({
  entryPoints: ["src/main.ts"],
  bundle: true,
  external: ["obsidian", "electron", "@codemirror/*", "@lezer/*"],
  format: "cjs",
  target: "es2022",
  platform: "node",
  outfile: "dist/main.js",
  sourcemap: prod ? false : "inline",
  minify: prod,
  treeShaking: true,
  logLevel: "info",
});

// Copy manifest and styles to dist
cpSync("manifest.json", "dist/manifest.json");
cpSync("styles.css", "dist/styles.css");

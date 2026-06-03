import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { chmod } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { generateBuildInfo } from "./generate-build-info";
import { generateBundledSkills } from "./generate-skills";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const cliRoot = path.resolve(scriptDir, "..");
const repoRoot = path.resolve(cliRoot, "..");
const distDir = path.join(cliRoot, "dist");
const outfile = path.join(distDir, "html-anything.cjs");
const skillsSrc = path.join(repoRoot, "next", "src", "lib", "templates", "skills");
const skillsDest = path.join(distDir, "assets", "skills");

async function main(): Promise<void> {
  if (!existsSync(skillsSrc)) {
    throw new Error(`Missing bundled skills directory: ${skillsSrc}`);
  }

  generateBuildInfo();
  generateBundledSkills();

  rmSync(distDir, { recursive: true, force: true });
  mkdirSync(distDir, { recursive: true });

  await build({
    entryPoints: [path.join(cliRoot, "src", "index.ts")],
    outfile,
    bundle: true,
    platform: "node",
    target: "node22",
    format: "cjs",
    nodePaths: [path.join(cliRoot, "node_modules"), path.join(repoRoot, "node_modules")],
    logLevel: "info",
  });

  cpSync(skillsSrc, skillsDest, { recursive: true });
  await chmod(outfile, 0o755);

  console.log(`Built ${path.relative(repoRoot, outfile)}`);
  console.log(`Copied skills to ${path.relative(repoRoot, skillsDest)}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});

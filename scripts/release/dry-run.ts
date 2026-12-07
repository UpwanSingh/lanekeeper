// Release dry run (PLAN.md §32; ADR 0016): builds every release artifact into dist-release/ without publishing
// anything — the npm package (with `npm publish --dry-run`), the GitHub Action bundle, single-file binaries for each
// platform (Bun), the self-host Docker image — then SHA256SUMS, a cosign signature over it (an ephemeral key; CI
// signs keyless through GitHub's OIDC), and CycloneDX SBOMs (syft). cosign and syft run from their pinned images.
//
//   BUN=/path/to/bun node scripts/release/dry-run.ts [--skip-binaries] [--skip-docker]
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const out = join(root, "dist-release");
const args = new Set(process.argv.slice(2));
const COSIGN = "ghcr.io/sigstore/cosign/cosign:v2.6.1";
const SYFT = "anchore/syft:v1.57.2";
/**
 * Release binaries and their Bun cross-compile targets (`bun build --compile --target`). The x64 Linux and Windows
 * builds use Bun's baseline runtime, which doesn't need AVX2 (older servers, some VMs and CI runners lack it).
 */
const TARGETS = {
  "darwin-arm64": "bun-darwin-arm64",
  "darwin-x64": "bun-darwin-x64",
  "linux-x64": "bun-linux-x64-baseline",
  "linux-arm64": "bun-linux-arm64",
  "windows-x64": "bun-windows-x64-baseline",
} as const;

const run = (cmd: string, argv: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) =>
  execFileSync(cmd, argv, {
    cwd: opts.cwd ?? root,
    env: { ...process.env, ...opts.env },
    stdio: ["ignore", "pipe", "inherit"],
    maxBuffer: 512 * 1024 * 1024, // SBOMs are several MB
  })
    .toString()
    .trim();
const step = (name: string) => console.log(`\n== ${name}`);
const version = (
  JSON.parse(readFileSync(join(root, "packages/cli/package.json"), "utf8")) as { version: string }
).version;

rmSync(out, { recursive: true, force: true });
for (const d of ["npm", "action", "bin", "sbom"]) mkdirSync(join(out, d), { recursive: true });

step("build");
run("pnpm", ["--filter", "lanekeeper", "--filter", "@lanekeeper/action", "build"]);

step("npm package");
run("pnpm", ["pack", "--pack-destination", join(out, "npm")], { cwd: join(root, "packages/cli") });
const tarball = join(out, "npm", `lanekeeper-${version}.tgz`);
// A version already on npm (published by hand, or by an earlier run) can't be published again, so npm refuses even
// the dry run; the tarball was still packed and is what the binaries and smoke tests use.
let dry = "";
try {
  dry = run("npm", ["publish", "--dry-run", "--access", "public", "--json", tarball]);
} catch (err) {
  const out = String((err as { stdout?: Buffer }).stdout ?? "");
  if (!/previously published version/.test(out)) throw err;
  console.log(
    `npm: lanekeeper@${version} is already published; the packed tarball is kept for the other steps`,
  );
}
if (dry) {
  // npm 11 keys the --json report by package name.
  const report = JSON.parse(dry.slice(dry.indexOf("{"))) as Record<
    string,
    { id: string; files: unknown[]; size: number }
  >;
  const published = report.lanekeeper;
  if (!published)
    throw new Error(`npm publish --dry-run reported no lanekeeper package: ${dry.slice(0, 300)}`);
  console.log(
    `npm publish --dry-run: ${published.id}, ${published.files.length} files, ${(published.size / 1e6).toFixed(1)} MB`,
  );
}

step("GitHub Action bundle");
// The Action is open (Apache-2.0): its bundle carries the LICENSE and a NOTICE.
const licenseDir = mkdtempSync(join(tmpdir(), "lk-action-license-"));
writeFileSync(join(licenseDir, "LICENSE"), readFileSync(join(root, "LICENSE"), "utf8"));
writeFileSync(
  join(licenseDir, "NOTICE"),
  "Lanekeeper\nCopyright 2026 Upwan Singh\n\nLicensed under the Apache License, Version 2.0 (see LICENSE).\nThe third-party software it bundles, and their licenses: dist/THIRD-PARTY-NOTICES.md.\n",
);
run("tar", [
  "-czf",
  join(out, "action", `lanekeeper-action-${version}.tgz`),
  "-C",
  join(root, "packages/action"),
  "action.yml",
  "dist",
  "-C",
  licenseDir,
  "LICENSE",
  "NOTICE",
]);
rmSync(licenseDir, { recursive: true, force: true });

if (!args.has("--skip-binaries")) {
  step("binaries");
  // biome-ignore lint/suspicious/noUndeclaredEnvVars: run directly with node, not through turbo
  const bun = process.env.BUN ?? "bun";
  const dist = join(root, "packages/cli/dist");
  const assets = ["wasm", "grammars", "queries"].flatMap((d) =>
    readdirSync(join(dist, d)).map((f) => join(d, f)),
  );
  for (const [platform, target] of Object.entries(TARGETS)) {
    const file = join(out, "bin", `lk-${platform}${platform.startsWith("windows") ? ".exe" : ""}`);
    // Assets keep their directories (wasm/, grammars/, queries/), which is where the code looks for them.
    run(
      bun,
      [
        "build",
        "--compile",
        `--target=${target}`,
        "bin.js",
        ...assets,
        "--asset-naming=[dir]/[name].[ext]",
        "--outfile",
        file,
      ],
      { cwd: dist },
    );
    console.log(`${relative(root, file)}  ${(statSync(file).size / 1e6).toFixed(0)} MB`);
  }
  // The binaries inline the CLI's dependencies; their licenses ship as a release asset beside them (the npm
  // package and the Action bundle carry the same file in dist/).
  mkdirSync(join(out, "notices"), { recursive: true });
  copyFileSync(join(dist, "THIRD-PARTY-NOTICES.md"), join(out, "notices", "THIRD-PARTY-NOTICES.md"));
}

let image: string | null = null;
if (!args.has("--skip-docker")) {
  step("Docker image (self-host)");
  run("docker", ["build", "-q", "-f", "apps/server/Dockerfile", "-t", `lanekeeper-server:${version}`, "."]);
  image = run("docker", ["image", "inspect", "--format", "{{.Id}}", `lanekeeper-server:${version}`]);
  writeFileSync(join(out, "docker-image.txt"), `lanekeeper-server:${version} ${image}\n`);
  console.log(`lanekeeper-server:${version} ${image}`);
}

step("SBOMs (CycloneDX)");
const syft = (source: string, file: string, mount: string[]) =>
  writeFileSync(
    join(out, "sbom", file),
    run("docker", ["run", "--rm", ...mount, SYFT, source, "-o", "cyclonedx-json", "-q"]),
  );
syft("dir:/src", "lanekeeper-repo.cdx.json", ["-v", `${root}:/src:ro`]);
if (image)
  syft(`docker:lanekeeper-server:${version}`, "lanekeeper-server.cdx.json", [
    "-v",
    "/var/run/docker.sock:/var/run/docker.sock",
  ]);

step("checksums");
const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((f) =>
    statSync(join(dir, f)).isDirectory() ? files(join(dir, f)) : [join(dir, f)],
  );
// Release assets are uploaded side by side, so the list names files without their directory (`sha256sum -c`
// then works in a folder of downloads, and the install script finds its binary by name).
const released = files(out).sort();
const names = released.map((f) => basename(f));
if (new Set(names).size !== names.length)
  throw new Error(`two release assets share a name: ${names.join(", ")}`);
const sums = released
  .map((f, i) => `${createHash("sha256").update(readFileSync(f)).digest("hex")}  ${names[i]}`)
  .join("\n");
writeFileSync(join(out, "SHA256SUMS"), `${sums}\n`);
console.log(`SHA256SUMS: ${sums.split("\n").length} files`);

step("signature (cosign, ephemeral key)");
const keys = mkdtempSync(join(tmpdir(), "lk-cosign-"));
try {
  const cosign = (argv: string[]) =>
    run("docker", [
      "run",
      "--rm",
      // As the caller, so it can write the key and signature into these directories (on Linux the mounts keep
      // host ownership, and the image's own user would be refused).
      ...(process.getuid && process.getgid ? ["--user", `${process.getuid()}:${process.getgid()}`] : []),
      "-e",
      "HOME=/keys",
      "-e",
      "COSIGN_PASSWORD=",
      "-v",
      `${keys}:/keys`,
      "-v",
      `${out}:/out`,
      "-w",
      "/keys",
      COSIGN,
      ...argv,
    ]);
  cosign(["generate-key-pair"]);
  cosign([
    "sign-blob",
    "--yes",
    "--key",
    "/keys/cosign.key",
    "--output-signature",
    "/out/SHA256SUMS.sig",
    "--tlog-upload=false",
    "/out/SHA256SUMS",
  ]);
  writeFileSync(join(out, "cosign.pub"), readFileSync(join(keys, "cosign.pub")));
  cosign([
    "verify-blob",
    "--key",
    "/out/cosign.pub",
    "--signature",
    "/out/SHA256SUMS.sig",
    "--insecure-ignore-tlog=true",
    "/out/SHA256SUMS",
  ]);
  console.log("SHA256SUMS signed and verified (dry-run key; not uploaded to a transparency log)");
} finally {
  rmSync(keys, { recursive: true, force: true });
}

console.log(`\nRelease dry run for ${version} is in ${relative(root, out)}/. Nothing was published.`);

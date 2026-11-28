// Writes the Homebrew formula for the `upwansingh/tap` tap (repository UpwanSingh/homebrew-tap; PLAN.md §32;
// ADR 0016, 0022) from a release's SHA256SUMS: one prebuilt binary per platform, installed as `lanekeeper` with an
// `lk` link. The release workflow passes its own repository; the default is the project's.
//
//   node scripts/release/homebrew.ts <version> <SHA256SUMS> <out.rb> [owner/repo]
import { readFileSync, writeFileSync } from "node:fs";
import { siteUrl } from "../../apps/web/scripts/site-url.ts";

const [version, sumsFile, outFile, repo = "UpwanSingh/lanekeeper"] = process.argv.slice(2);
if (!version || !sumsFile || !outFile) {
  console.error("usage: node scripts/release/homebrew.ts <version> <SHA256SUMS> <out.rb> [owner/repo]");
  process.exit(2);
}
const sums = new Map(
  readFileSync(sumsFile, "utf8")
    .trim()
    .split("\n")
    .map((line) => {
      const [hash, name] = line.split(/\s+/);
      return [name, hash] as const;
    }),
);

const binary = (platform: string, indent: string) => {
  const name = `lk-${platform}`;
  const hash = sums.get(name);
  if (!hash) throw new Error(`${sumsFile} has no entry for ${name}`);
  return [
    `${indent}url "https://github.com/${repo}/releases/download/v${version}/${name}"`,
    `${indent}sha256 "${hash}"`,
  ].join("\n");
};

const formula = `class Lanekeeper < Formula
  desc "Keeps every AI coding agent in its lane: detects clashes between parallel agents"
  homepage "${siteUrl()}"
  version "${version}"
  license "Apache-2.0"

  on_macos do
    on_arm do
${binary("darwin-arm64", "      ")}
    end
    on_intel do
${binary("darwin-x64", "      ")}
    end
  end

  on_linux do
    on_arm do
${binary("linux-arm64", "      ")}
    end
    on_intel do
${binary("linux-x64", "      ")}
    end
  end

  def install
    bin.install Dir["lk-*"].first => "lanekeeper"
    bin.install_symlink "lanekeeper" => "lk"
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/lanekeeper --version")
  end
end
`;
writeFileSync(outFile, formula);
console.log(`${outFile}: lanekeeper ${version}`);

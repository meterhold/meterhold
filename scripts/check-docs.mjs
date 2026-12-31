import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const errors = [];

function walkMarkdown(dir) {
  const results = [];
  if (!existsSync(dir)) return results;
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist" || entry === ".git" || entry === ".superpowers") {
      continue;
    }
    const full = path.join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      results.push(...walkMarkdown(full));
    } else if (entry.endsWith(".md")) {
      results.push(full);
    }
  }
  return results;
}

function stripCodeFences(markdown) {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const out = [];
  let inFence = false;
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) out.push(line);
  }
  return out.join("\n");
}

function extractLinks(markdown) {
  const stripped = stripCodeFences(markdown);
  const regex = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  const targets = [];
  for (const match of stripped.matchAll(regex)) {
    const raw = match[1];
    if (raw) targets.push(raw);
  }
  return targets;
}

// 1. Validate all local markdown links across repo docs & root markdown files
const repoMdFiles = [
  "README.md",
  "CHANGELOG.md",
  "CONTRIBUTING.md",
  "SECURITY.md",
  "TRADEMARK.md",
  "examples/README.md",
  "benchmarks/README.md",
]
  .map((rel) => path.join(ROOT, rel))
  .filter((p) => existsSync(p))
  .concat(walkMarkdown(path.join(ROOT, "docs")));

for (const file of repoMdFiles) {
  const relFile = path.relative(ROOT, file);
  const content = readFileSync(file, "utf8");
  for (const link of extractLinks(content)) {
    if (/^(https?:|mailto:|#)/i.test(link)) continue;
    const withoutAnchor = link.split("#")[0];
    if (!withoutAnchor) continue;
    const resolved = path.resolve(path.dirname(file), withoutAnchor);
    if (!existsSync(resolved)) {
      errors.push(`Broken local link in ${relFile}: (${link}) -> ${path.relative(ROOT, resolved)}`);
    }
  }
}

// 2. Enforce zero relative links in published PyPI & npm package READMEs
const packageReadmes = [
  "packages/core/README.md",
  "packages/aws/README.md",
  "packages/sdk/README.md",
  "packages/cli/README.md",
  "packages/python/README.md",
  "packages/dotnet/README.md",
];

for (const relFile of packageReadmes) {
  const abs = path.join(ROOT, relFile);
  if (!existsSync(abs)) {
    errors.push(`Missing package README: ${relFile}`);
    continue;
  }
  const content = readFileSync(abs, "utf8");
  for (const link of extractLinks(content)) {
    if (/^(https?:|mailto:|#)/i.test(link)) continue;
    errors.push(`Relative link in published package README ${relFile}: (${link}) — use an absolute GitHub URL`);
  }
}

// 3. Verify lockstep versions across npm packages, Python pyproject.toml, openapi.yaml, and CHANGELOG.md
const versionSources = [
  ["packages/core/package.json", JSON.parse(readFileSync(path.join(ROOT, "packages/core/package.json"), "utf8")).version],
  ["packages/aws/package.json", JSON.parse(readFileSync(path.join(ROOT, "packages/aws/package.json"), "utf8")).version],
  ["packages/sdk/package.json", JSON.parse(readFileSync(path.join(ROOT, "packages/sdk/package.json"), "utf8")).version],
  ["packages/cli/package.json", JSON.parse(readFileSync(path.join(ROOT, "packages/cli/package.json"), "utf8")).version],
  [
    "packages/lambda-api/package.json",
    JSON.parse(readFileSync(path.join(ROOT, "packages/lambda-api/package.json"), "utf8")).version,
  ],
];

const pyprojectText = readFileSync(path.join(ROOT, "packages/python/pyproject.toml"), "utf8");
const pyprojectMatch = pyprojectText.match(/^version\s*=\s*"([^"]+)"/m);
versionSources.push(["packages/python/pyproject.toml", pyprojectMatch?.[1] ?? "<missing>"]);

const dotnetPropsText = readFileSync(path.join(ROOT, "packages/dotnet/Directory.Build.props"), "utf8");
const dotnetPropsMatch = dotnetPropsText.match(/<Version>([^<]+)<\/Version>/);
versionSources.push(["packages/dotnet/Directory.Build.props", dotnetPropsMatch?.[1] ?? "<missing>"]);

const openapiText = readFileSync(path.join(ROOT, "openapi.yaml"), "utf8");
const openapiMatch = openapiText.match(/^\s*version:\s*["']?([^"'\r\n]+)["']?/m);
versionSources.push(["openapi.yaml", openapiMatch?.[1] ?? "<missing>"]);

const expectedVersion = versionSources[0][1];
for (const [label, version] of versionSources) {
  if (version !== expectedVersion) {
    errors.push(`Version mismatch: ${label} has "${version}", expected "${expectedVersion}"`);
  }
}

const changelogText = readFileSync(path.join(ROOT, "CHANGELOG.md"), "utf8");
if (!changelogText.includes(`## [${expectedVersion}]`)) {
  errors.push(`CHANGELOG.md is missing a section heading for "## [${expectedVersion}]"`);
}

if (errors.length > 0) {
  console.error("Documentation integrity check failed:\n" + errors.map((e) => `- ${e}`).join("\n"));
  process.exit(1);
}

console.log(
  `docs ok: verified ${repoMdFiles.length} markdown files, ${packageReadmes.length} registry READMEs, and lockstep v${expectedVersion} changelog`,
);

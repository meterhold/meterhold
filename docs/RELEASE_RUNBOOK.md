# Internal Release & Operations Runbook

This runbook documents the repeatable, zero-drift release procedure for cutting lockstep MeterHold releases across **npm** (`@meterhold/core`, `@meterhold/aws`, `@meterhold/sdk`, `meterhold`), **PyPI** (`meterhold`), **NuGet.org** (`MeterHold.Sdk`, `MeterHold.Sdk.Extensions.AI`), **GitHub Releases** (`lambda.zip`), and the companion Terraform registry module (`meterhold/terraform-aws-meterhold`).

---

## 1. One-Time PyPI OIDC Trusted Publisher Setup (Required Before First PyPI Release)

`.github/workflows/publish.yml` (`publish-pypi`) publishes to PyPI using short-lived OIDC tokens (`pypa/gh-action-pypi-publish`)—never a long-lived `PYPI_API_TOKEN`:

1. On **GitHub (`meterhold/meterhold`)**: Settings → Environments → create environment **`pypi`** (optionally enable required reviewers or branch/tag protection for `v*` tags).
2. On **PyPI (`pypi.org`)**: Account Settings → Publishing → **Add a new pending publisher**:
   - **PyPI Project Name:** `meterhold`
   - **Owner:** `meterhold`
   - **Repository name:** `meterhold`
   - **Workflow name:** `publish.yml`
   - **Environment name:** `pypi`

### 1b. One-Time NuGet.org API Key Setup (Required Before First NuGet Release)

`.github/workflows/publish.yml` (`publish-nuget`) publishes `MeterHold.Sdk` and `MeterHold.Sdk.Extensions.AI` (`.nupkg` + `.snupkg` symbols) when `NUGET_API_KEY` is present in the `nuget` GitHub environment (and skips cleanly without blocking npm/PyPI if unset):

1. On **NuGet.org**: API Keys → Create a scoped key for `MeterHold.Sdk*` (`Push new packages and package versions`).
2. On **GitHub (`meterhold/meterhold`)**: Settings → Environments → create environment **`nuget`** → add secret `NUGET_API_KEY`.

---

## 2. Lockstep Version Bump Checklist

Whenever cutting a new release `X.Y.Z`, keep all version references in lockstep:

1. `packages/core/package.json` (`version`)
2. `packages/aws/package.json` (`version`)
3. `packages/sdk/package.json` (`version`)
4. `packages/cli/package.json` (`version`)
5. `packages/lambda-api/package.json` (`version`)
6. `packages/lambda-api/src/handler.ts` (`SERVICE_VERSION`)
7. `packages/cli/src/commands/dev.ts` (`version` in `/healthz`)
8. `packages/cli/src/mcp.ts` (`serverInfo.version`)
9. `openapi.yaml` (`info.version`)
10. `packages/python/pyproject.toml` (`project.version`)
11. `packages/dotnet/Directory.Build.props` (`<Version>`, `<AssemblyVersion>`, `<FileVersion>`)
12. `packages/dotnet/src/MeterHold.Sdk/MeterHoldTelemetry.cs` (`InstrumentationVersion`)
13. `CHANGELOG.md` (add `[X.Y.Z]` section with upgrade notes)

---

## 3. Pre-Tag Local Verification Gate (PowerShell / Bash)

Run all checks on `main` (or the release PR branch) before tagging:

```bash
node scripts/sync-rate-cards.mjs --check
node scripts/check-terraform-sync.mjs --require
node scripts/check-docs.mjs
node scripts/gen-llms-txt.mjs --check
pnpm run lint
pnpm run typecheck
pnpm run build
pnpm run build:lambda
pnpm run test
PYTHONPATH=packages/python/src python -W error::ResourceWarning -m unittest discover -s packages/python/tests -v
dotnet build packages/dotnet/MeterHold.sln -c Release
dotnet test packages/dotnet/MeterHold.sln -c Release --no-build
dotnet build examples/dotnet-tranche-demo/DotnetTrancheDemo.csproj -c Release
REQUIRE_DOTNET=1 pnpm run test:polyglot
terraform -chdir=infra/terraform fmt -check
terraform -chdir=infra/terraform validate
```

Optional live AWS validation (provisions isolated stack, runs 20-way burst & EventBridge SQS assertions, tears down everything):

```bash
CONFIRM_LIVE_AWS=1 pnpm smoke:live
```

---

## 4. Cut & Tag the Release

1. Merge the release PR into `main` and wait for `.github/workflows/ci.yml` (`verify` + `python-sdk` 3.11/3.12 + `dotnet-sdk` 8/10) to go green on `main`.
2. Pull `main`, create an annotated tag matching `v<X.Y.Z>`, and push:
   ```bash
   git checkout main
   git pull --ff-only
   git tag -a v0.5.0 -m "MeterHold v0.5.0"
   git push origin v0.5.0
   ```
3. Monitor `.github/workflows/publish.yml` (`publish` + `publish-pypi` + `publish-nuget` + GitHub Release `lambda.zip`):
   - `publish-pypi` automatically verifies `GITHUB_REF_NAME == v<pyproject.version>`, runs `unittest -W error::ResourceWarning`, builds `sdist` + `wheel`, and publishes via OIDC.
   - `publish-nuget` verifies `GITHUB_REF_NAME == v<Directory.Build.props Version>`, runs `dotnet test -c Release`, packs `.nupkg` + `.snupkg`, and pushes to NuGet.org.
4. **Companion Terraform Module Sync (`meterhold/terraform-aws-meterhold`):**
   - If `infra/terraform/*.tf` changed since the prior tag, sync into `terraform-aws-meterhold`, open & merge a PR, and tag `v<X.Y.Z>` on `meterhold/terraform-aws-meterhold`.
   - Confirm `node scripts/check-terraform-sync.mjs --require` passes.

---

## 5. Post-Publish Verification

```bash
# Verify npm registry propagation (allow ~30s for CDN)
npm view meterhold version --prefer-online
npm view @meterhold/sdk version --prefer-online

# Verify PyPI propagation in a clean virtualenv
pip install --no-cache-dir meterhold==0.5.0
python -c "import meterhold; print(meterhold.__version__)"

# Verify NuGet.org propagation
dotnet package search MeterHold.Sdk --exact-match

# Verify GitHub Release lambda.zip asset
gh release view v0.5.0 --repo meterhold/meterhold
```

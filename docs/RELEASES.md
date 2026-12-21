# Releases

Every commit that reaches `production` and passes its checks is published as a GitHub Release
with a source tarball, checksums and a build provenance attestation. A host (StarlingTek) can
deploy a release instead of cloning the repository. This page covers how a release is cut, what
is in it, how to verify it and how StarlingTek should consume it.

The workflow is `.github/workflows/release.yml`; the tarball is built by `scripts/build-release.sh`.

## When a release is cut

A release is cut for a commit when all of these hold:

1. The commit was pushed to `production` (normally by the "Promote beta -> production" workflow).
2. `CI`, `CodeQL` and `Secret scan` all finished with success on that commit.
3. The commit is still the tip of `production` (a stale commit is never released).
4. No tag for it exists yet.

The `Release` workflow starts when any of the three checks finishes. Each start re-checks the
list above; the one that finds all three green does the release and the others stop with a notice.
There is also a manual run: Actions -> Release -> Run workflow, "Use workflow from: production".
It applies the same checks. It refuses to run from any other branch.

GitHub runs a `workflow_run` workflow from the copy of the file on the default branch (`beta`),
and a manual run from the branch you pick, so the file must be on `beta` for the automatic path and
on `production` for the manual button. The normal promotion puts it on both.

## Tag

`v<UTC commit date>-<7 character commit sha>`, for example `v2026.12.21-06d8c76`.

- It matches the scheme of the StarlingTek repository's own releases, so one tool can read both.
- The date is the commit's own date, so the tag does not depend on when the run happened.
- The tag is unique per commit. Existing tags and releases are never overwritten or edited. A
  re-run for a released commit does nothing. A draft left by a failed run (it has no tag yet) is
  replaced.
- The tag is created at the exact commit by publishing the release. The `package.json` version is
  recorded in the release notes, not in the tag, because `package.json` is not bumped per release.
- GitHub's "latest" release is the newest one published, which is what a puller should follow.

## Assets

For tag `T`:

| Asset | What it is |
|---|---|
| `cubhouse-T.tar.gz` | `git archive` of the commit. The deployable artifact. |
| `cubhouse-T.sbom.cdx.json` | CycloneDX SBOM of the production dependencies. |
| `SHA256SUMS` | `sha256sum` lines for the two files above. |

Tarball layout: no top-level directory. `Dockerfile`, `package.json`, `package-lock.json`, `src/`,
`public/`, `scripts/` sit at the archive root, exactly what `git archive <sha> | tar -x` gives a
build context today. There is no `node_modules`; the `Dockerfile` runs `npm ci --omit=dev` itself,
and `.dockerignore` keeps tests, docs and `.github` out of the image. The commit id is also stored
in the tar header (`git get-tar-commit-id < cubhouse-T.tar`).

The tarball is reproducible: files in git's order, every mtime set to the commit time, owner root,
gzip without a name or timestamp. Building the same commit twice gives the same checksum.

The build refuses to produce a tarball if it holds `.git`, `.kiro`, `node_modules`, top-level
`data/` or `media/`, any `.env` file other than `.env.example`, any `.pem` or `.key` file, or any
file list that differs from the commit. It also runs the forbidden-names check on the commit.
Secret scanning (gitleaks) has to have passed on the commit before the release starts.

## Verify

```bash
gh release download v2026.12.21-06d8c76 --repo Ubiquitouskiwi/CubHouse
sha256sum -c SHA256SUMS                    # integrity
gh attestation verify cubhouse-v2026.12.21-06d8c76.tar.gz \
  --repo Ubiquitouskiwi/CubHouse           # built by this repository's Release workflow
```

`gh attestation verify` checks a signed provenance statement (Sigstore) saying this exact file was
built by `Ubiquitouskiwi/CubHouse` in the `Release` workflow, from the commit named in the
statement. Add `--signer-workflow Ubiquitouskiwi/CubHouse/.github/workflows/release.yml` to pin the
workflow. The checksum file alone proves only that the download is intact. The attestation proves where it came from.

## How StarlingTek should consume a release

Today `stk` mirrors the repository with `git clone --bare`, resolves the tip of the tracked branch
(`git.remoteHead`), exports that commit with `git archive` (`git.exportTree`) and builds the image
from it. A release tarball is the same tree, so only the "resolve the target" and "export the tree"
steps change. The Dockerfile generation, build, health check and cutover stay as they are.

Suggested change in `StarlingtekInfrastructure`:

1. New project field `source` (`git` default, or `release`), next to `branch` in
   `control-plane/src/core/project-fields.js`. With `release`, `repo` is still `owner/name` and
   `branch` is ignored.
2. New `control-plane/src/core/release-source.js`, modelled on `selfupdate.js` (it already has the
   GitHub release listing, asset download, `SHA256SUMS` check and extraction):
   - `latest(project)`: `GET /repos/{repo}/releases/latest`, return `{ tag, sha, assets }`. The sha is
     `target_commitish` of the release, which the workflow sets to the full commit; resolve it with
     `GET /repos/{repo}/git/ref/tags/{tag}` for certainty. For a public repo no token is needed.
   - `fetchTree(project, tag)`: download the tarball and `SHA256SUMS`, require the checksum entry
     to match, extract to the build directory (same place `exportTree` writes, `build/<sha12>`).
     Optionally run `gh attestation verify` (or the REST attestations API) when `gh` is present,
     and fail the deploy on a mismatch; log a warning when it cannot run.
3. `deployer.js`: where it calls `git.remoteHead` and `git.exportTree`, branch on
   `project.source === 'release'` and call `releaseSource.latest` / `fetchTree`. A manual
   `stk deploy --sha <sha>` maps to the release whose tag ends with that sha.
4. `jobs/poller.js`: when `source` is `release`, compare `latest().sha` with the deployed sha instead
   of `remoteHead`, and report `behind_count` as 0 or 1.
5. Rollback keeps working: `rebuildImage` re-exports by sha, so store the release tag on the
   `release` row and fetch that tag's tarball again. A pruned release is not an issue; releases are
   never deleted.
6. Migrate with `stk set cubhouse source=release`. Going back is `stk set cubhouse source=git`.

What a puller must not do: follow a tag that is not the "latest" release without verifying the
checksum, accept an asset not listed in `SHA256SUMS`, or send the GitHub token to the download CDN
(`selfupdate.js` already drops it on the redirect).

## First release

1. Merge this change into `beta` through a pull request.
2. Run "Promote beta -> production" (or wait for its monthly run). The push to `production` runs CI,
   CodeQL and Secret scan; when the last one succeeds, `Release` publishes the first release.
3. If the promotion has already happened before this change, promote again, or run Actions ->
   Release -> Run workflow on `production` once the file is there.

Settings to check once: Actions -> General -> Workflow permissions can stay "Read repository
contents"; the workflow asks for what it needs per job. If the repository ruleset protects tags,
let the `github-actions` app create `v*` tags. Artifact attestations need a public repository
(this one is) or GitHub Enterprise Cloud.

## If a release failed

Open the failed `Release` run. Nothing is published until the last step, so a failure before it
leaves no release and a re-run is safe. A re-run for a commit that is no longer the production tip
stops by design; the newer commit gets its own release.

#!/usr/bin/env bash
# Builds the release source tarball and its SHA256SUMS for one commit.
#
#   scripts/build-release.sh <tag> <out-dir> [<commit>]
#
# The tarball is `git archive` of the exact commit: files in git's sorted order,
# every mtime set to the commit time, owner root, gzip without a name or
# timestamp. The same commit therefore always produces the same bytes. It has no
# top-level directory (the layout StarlingTek's own `git archive` export has), so
# `Dockerfile`, `package.json`, `src/` sit at the archive root. No node_modules:
# the Dockerfile runs `npm ci --omit=dev` itself.
#
# Refuses to produce a tarball that holds anything that looks like a secret or a
# git directory, or that differs from the commit's file list. Run from the repo.
set -euo pipefail

if [ "$#" -lt 2 ] || [ "$#" -gt 3 ]; then
  echo "usage: $0 <tag> <out-dir> [<commit>]" >&2
  exit 2
fi
tag="$1"
out="$2"
commit="${3:-HEAD}"

if ! grep -Eq '^v[0-9]{4}\.[0-9]{2}\.[0-9]{2}-[0-9a-f]{7,40}$' <<<"$tag"; then
  echo "bad tag '$tag' (want vYYYY.MM.DD-<shortsha>)" >&2
  exit 2
fi

sha="$(git rev-parse --verify "${commit}^{commit}")"
mkdir -p "$out"
asset="cubhouse-${tag}.tar.gz"

# --prefix is deliberately empty; --mtime is implied by git (commit time).
git archive --format=tar "$sha" \
  | gzip -n -9 > "$out/$asset"

# 1. Nothing that must never ship.
listing="$(tar -tzf "$out/$asset")"
bad="$(printf '%s\n' "$listing" | grep -E '(^|/)(\.git|\.kiro|node_modules)(/|$)|^(data|media)(/|$)|(^|/)\.env($|\.)|\.(pem|key)$' \
  | grep -vE '(^|/)\.env\.example$' || true)"
if [ -n "$bad" ]; then
  echo "refusing to release: forbidden paths in the tarball:" >&2
  printf '%s\n' "$bad" >&2
  exit 1
fi

# 2. The tarball holds exactly the commit's files (no more, no fewer).
want="$(git ls-tree -r --name-only "$sha" | sort)"
have="$(printf '%s\n' "$listing" | grep -v '/$' | sort)"
if [ "$want" != "$have" ]; then
  echo "refusing to release: tarball file list differs from commit $sha" >&2
  exit 1
fi

# 3. The files the Dockerfile builds from are present.
for f in Dockerfile package.json package-lock.json src/server.js; do
  grep -qx "$f" <<<"$have" || { echo "missing $f in tarball" >&2; exit 1; }
done

# Checksums cover every cubhouse-* file in the directory (the SBOM, if the
# workflow put one there first). shasum is the macOS spelling for local runs.
if command -v sha256sum >/dev/null 2>&1; then sum=(sha256sum); else sum=(shasum -a 256); fi
( cd "$out" && "${sum[@]}" cubhouse-* > SHA256SUMS )
echo "asset:  $out/$asset"
echo "commit: $sha"
cat "$out/SHA256SUMS"

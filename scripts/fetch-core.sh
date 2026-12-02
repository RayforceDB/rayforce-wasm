#!/bin/sh
# Managed source preparation; never replace the previous checkout on refusal.
set -eu
[ "$#" -eq 5 ] || { echo "usage: fetch-core.sh DEST URL REF COMMIT PATCH" >&2; exit 2; }
dest=$1 url=$2 ref=$3 commit=$4 patch=$5
case "$commit" in ''|*[!0-9a-f]*) echo "expected a full lowercase commit SHA" >&2; exit 2;; esac
[ "${#commit}" -eq 40 ] || { echo "expected a full commit SHA" >&2; exit 2; }
refuse_linked() {
  if [ -L "$dest" ] || [ -f "$dest/.git" ]; then
    echo "refusing to replace a symlink or linked core worktree" >&2
    exit 1
  fi
}
refuse_linked
mkdir -p "$(dirname "$dest")"
tmp=$(mktemp -d "$(dirname "$dest")/.rayforce-fetch.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
git init -q "$tmp"
git -C "$tmp" remote add origin "$url"
# Retain only an explicitly requested tag, never auto-follow unrelated tags.
# Short numeric release and prerelease names mean tags; colliding branches must
# use refs/heads/... . Metadata still comes from the fetched tag at verified HEAD.
case "$ref" in
  refs/tags/*) fetch_ref="$ref:$ref" ;;
  *)
    if printf '%s\n' "$ref" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z][0-9A-Za-z.-]*)?$'; then
      fetch_ref="refs/tags/$ref:refs/tags/$ref"
    else
      fetch_ref=$ref
    fi
    ;;
esac
git -C "$tmp" fetch --depth 1 --no-tags origin "$fetch_ref"
git -C "$tmp" checkout -q --detach FETCH_HEAD
actual=$(git -C "$tmp" rev-parse HEAD)
[ "$actual" = "$commit" ] || {
  echo "RAYFORCE_REF resolves to $actual, not RAYFORCE_COMMIT $commit; override both together" >&2
  exit 1
}
git -C "$tmp" apply "$patch"
# Builds/pulls must be serialized. Repeat the worktree refusal before replacement.
refuse_linked
rm -rf "$dest"
mv "$tmp" "$dest"

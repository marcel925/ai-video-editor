# Sourced from the editor root, including when it sits inside a larger repo.
# Serialize the pull and install together, so another updater sees the new HEAD.
lock_updates() {
  local lock
  lock=$(git rev-parse --git-path editor-update.lock) || exit 2
  if [ "${EDITOR_UPDATE_LOCK:-}" != "$lock" ]; then
    export EDITOR_UPDATE_LOCK="$lock"
    if command -v lockf >/dev/null 2>&1; then
      exec lockf -k -s -t 120 "$lock" bash "$@"
    elif command -v flock >/dev/null 2>&1; then
      exec flock -w 120 "$lock" bash "$@"
    else
      echo "update: lockf or flock is required to serialize dependency updates" >&2
      exit 2
    fi
  fi
}

stage_install() (
  local dir="$1" stage
  stage=$(mktemp -d "$(git rev-parse --git-path "editor-${dir##*/}.XXXXXXXX")") || exit 2
  cp "$dir/package.json" "$dir/package-lock.json" "$stage/" || exit 2
  if ! (cd "$stage" && npm ci --offline --no-fund --no-audit) || [ ! -d "$stage/node_modules" ]; then
    echo "update: offline install failed for $dir. Current packages are unchanged." >&2
    exit 2
  fi
  mv "$dir/node_modules" "$stage/previous" || exit 2
  if ! mv "$stage/node_modules" "$dir/node_modules"; then
    mv "$stage/previous" "$dir/node_modules" || echo "update: recover packages from $stage/previous" >&2
    exit 2
  fi
  echo "update: refreshed $dir. Previous packages are in $stage/previous"
)

refresh_locks() {
  local before="$1" dir pending
  local dirs=(motion hyperframes)
  for dir in "${dirs[@]}"; do
    [ -f "$dir/package-lock.json" ] || continue
    # Setup installs only the selected graphics engine. Leave the other one alone.
    [ -d "$dir/node_modules" ] || continue
    pending=$(git rev-parse --git-path "editor-${dir##*/}-install.pending") || return 2
    if ! git diff --quiet "$before" HEAD -- "$dir/package-lock.json" "$dir/package.json"; then
      printf '%s\n' pending > "$pending" || return 2
    fi
  done
  for dir in "${dirs[@]}"; do
    pending=$(git rev-parse --git-path "editor-${dir##*/}-install.pending") || return 2
    [ -s "$pending" ] || continue
    if [ -L "$dir/node_modules" ] || ! git diff --quiet HEAD -- "$dir/package.json" "$dir/package-lock.json"; then
      echo "update: check local edits or linked packages in $dir before installing" >&2
      return 2
    fi
    stage_install "$dir" || return 2
    : > "$pending" || return 2
  done
}

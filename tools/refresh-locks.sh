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
  local dir="$1" stage mode="${install_mode:---offline}"
  stage=$(mktemp -d "$(git rev-parse --git-path "editor-${dir##*/}.XXXXXXXX")") || exit 1
  trap 'if [ ! -e "$stage/previous" ]; then rm -rf "$stage"; fi' EXIT
  cp "$dir/package.json" "$dir/package-lock.json" "$stage/" || exit 1
  if ! (cd "$stage" && npm ci "$mode" --no-fund --no-audit) || [ ! -d "$stage/node_modules" ]; then
    echo "update: ${mode#--} install failed for $dir. You can keep editing with the current packages." >&2
    echo "When online, run bash tools/update.sh --online from $PWD to download missing packages." >&2
    exit 1
  fi
  if ! cmp -s "$stage/package.json" "$dir/package.json" ||
     ! cmp -s "$stage/package-lock.json" "$dir/package-lock.json"; then
    echo "update: package files changed during install in $dir. Run the update again." >&2
    exit 1
  fi
  mv "$dir/node_modules" "$stage/previous" || exit 1
  if ! mv "$stage/node_modules" "$dir/node_modules"; then
    mv "$stage/previous" "$dir/node_modules" || echo "update: recover packages from $stage/previous" >&2
    exit 1
  fi
  echo "update: refreshed $dir. Previous packages are in $stage/previous"
)

refresh_locks() {
  local before="$1" dir pending baseline
  local dirs=(motion hyperframes)
  for dir in "${dirs[@]}"; do
    pending=$(git rev-parse --git-path "editor-${dir##*/}-install.pending") || return 1
    # Keep the original revision across failures so a reversal needs no install.
    if [ -s "$pending" ]; then
      baseline=$(cat "$pending") || continue
      if [ "$baseline" != pending ] && git diff --quiet "$baseline" HEAD -- "$dir/package.json" "$dir/package-lock.json"; then
        : > "$pending"
        continue
      fi
    else
      [ -d "$dir/node_modules" ] && [ -f "$dir/package-lock.json" ] || continue
      git diff --quiet "$before" HEAD -- "$dir/package.json" "$dir/package-lock.json" && continue
      printf '%s\n' "$before" > "$pending" || continue
    fi
    if [ ! -d "$dir/node_modules" ] || [ -L "$dir/node_modules" ] ||
       [ ! -f "$dir/package-lock.json" ] || [ ! -f "$dir/package.json" ] ||
       ! git diff --quiet HEAD -- "$dir/package.json" "$dir/package-lock.json" ||
       ! git diff --cached --quiet HEAD -- "$dir/package.json" "$dir/package-lock.json"; then
      echo "update: skipped $dir. Check local edits and installed packages before retrying." >&2
      continue
    fi
    if stage_install "$dir"; then : > "$pending"; fi
  done
}

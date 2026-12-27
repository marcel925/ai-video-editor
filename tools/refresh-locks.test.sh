#!/usr/bin/env bash
# Exercise real fast-forwards with a local upstream and an npm stand-in.
set -eu
tools=$(cd "$(dirname "$0")" && pwd)
sandbox=$(mktemp -d)
trap 'rm -rf "$sandbox"' EXIT
cd "$sandbox"
git init -q -b main upstream
cd upstream
git config user.name Fixture
git config user.email fixture@example.invalid
git config commit.gpgsign false
mkdir -p tools motion hyperframes
cp "$tools"/{update,refresh-locks}.sh tools/
for dir in motion hyperframes; do
  echo "$dir" > "$dir/package.json"
  echo '{}' > "$dir/package-lock.json"
done
git add .
git commit -qm base
cd ..
git clone -q upstream checkout
mkdir -p bin checkout/{motion,hyperframes}/node_modules
export PATH="$sandbox/bin:$PATH" INSTALL_LOG="$sandbox/log"
cat >bin/npm <<'MOCK'
#!/bin/bash
echo "$(cat package.json) $*" >>"$INSTALL_LOG"
mkdir node_modules
touch node_modules/new
[ -z "${FAIL_INSTALL:-}" ]
MOCK
chmod +x bin/npm
echo first > upstream/hyperframes/package-lock.json
git -C upstream commit -qam hyperframes
cd checkout
bash tools/update.sh & one=$!
bash tools/update.sh & two=$!
wait "$one"
wait "$two"
[ "$(cat "$INSTALL_LOG")" = 'hyperframes ci --offline --no-fund --no-audit' ]
echo next > ../upstream/motion/package-lock.json
git -C ../upstream commit -qam motion
touch motion/node_modules/old
FAIL_INSTALL=1 bash tools/update.sh 2>warning
grep -q "offline install failed" warning
[ -f motion/node_modules/old ] && [ ! -f motion/node_modules/new ] || exit 1
bash tools/update.sh
[ -f motion/node_modules/new ]
bash tools/update.sh
[ "$(grep -c '^motion ci --offline ' "$INSTALL_LOG")" -eq 2 ]

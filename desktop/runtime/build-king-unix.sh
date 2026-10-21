#!/usr/bin/env bash
set -euo pipefail
task_root=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
cd "$task_root"
task_platform=$(node -p 'process.platform')
task_arch=$(node -p 'process.arch')
task_build="$task_root/.kingrt/build/php/$task_platform-$task_arch"
task_stage="$task_root/.kingrt/runtime/$task_platform-$task_arch/php-runtime"
task_jobs=${KINGRT_BUILD_JOBS:-2}
case "$task_jobs" in ''|*[!0-9]*) echo 'KINGRT_BUILD_JOBS must be a positive integer' >&2; exit 1;; esac
test "$task_jobs" -ge 1
test -x "$task_build/install/bin/phpize"
test -x "$task_build/install/bin/php-config"
test -f "$task_build/openssl-install/lib/libssl.a"
test -f "$task_build/openssl-install/lib/libcrypto.a"
task_source=$(node desktop/runtime/king-source.cjs --path-only)
if [ "$task_platform" = darwin ]; then
  task_deployment=$(node -p 'require("./desktop/runtime/lock.json").macosDeploymentTarget')
  export MACOSX_DEPLOYMENT_TARGET="$task_deployment"
  export CFLAGS="-O2 -fPIC -mmacosx-version-min=$task_deployment"
  export CXXFLAGS="$CFLAGS"
  export LDFLAGS="-mmacosx-version-min=$task_deployment"
else
  export CFLAGS='-O2 -fPIC'
  export CXXFLAGS="$CFLAGS"
fi
(
  cd "$task_source/extension"
  "$task_build/install/bin/phpize"
  KING_BORINGSSL_CFLAGS="-I$task_build/openssl-install/include" \
  KING_BORINGSSL_LIBS="$task_build/openssl-install/lib/libssl.a $task_build/openssl-install/lib/libcrypto.a" \
    ./configure --enable-king --without-king-lsquic --with-php-config="$task_build/install/bin/php-config"
  make -j "$task_jobs"
)
mkdir -p "$task_stage/ext" "$task_stage/licenses" "$task_stage/provenance"
cp "$task_source/extension/modules/king.so" "$task_stage/ext/king.so"
cp "$task_source/LICENSE" "$task_stage/licenses/KingRT-LICENSE"
cp "$task_source/.kingrt-source.json" "$task_stage/provenance/king-source.json"
cp "$task_root/server/php/native/"*.patch "$task_stage/provenance/"
node desktop/runtime/seal.cjs "$task_stage"

#!/usr/bin/env bash
# Build only in .kingrt; do not install PHP, sodium or OpenSSL system-wide.
set -euo pipefail
task_root=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
cd "$task_root"
task_platform=$(node -p 'process.platform')
task_arch=$(node -p 'process.arch')
case "$task_platform/$task_arch" in
  darwin/arm64|darwin/x64|linux/x64|linux/arm64) ;;
  *) echo "Native Unix runtime build is unsupported: $task_platform/$task_arch" >&2; exit 1 ;;
esac
task_build="$task_root/.kingrt/build/php/$task_platform-$task_arch"
task_stage="$task_root/.kingrt/runtime/$task_platform-$task_arch/php-runtime"
task_jobs=${KINGRT_BUILD_JOBS:-2}
case "$task_jobs" in ''|*[!0-9]*) echo 'KINGRT_BUILD_JOBS must be a positive integer' >&2; exit 1;; esac
test "$task_jobs" -ge 1
node desktop/runtime/prepare.cjs --offline --extract
task_deployment=$(node -p 'require("./desktop/runtime/lock.json").macosDeploymentTarget')
if [ "$task_platform" = darwin ]; then
  export MACOSX_DEPLOYMENT_TARGET="$task_deployment"
  export CFLAGS="-O2 -fPIC -mmacosx-version-min=$task_deployment"
  export CXXFLAGS="$CFLAGS"
  export LDFLAGS="-mmacosx-version-min=$task_deployment"
else
  export CFLAGS='-O2 -fPIC'
  export CXXFLAGS="$CFLAGS"
fi
if [ ! -f "$task_build/sodium-install/lib/libsodium.a" ]; then
  (
    cd "$task_build/sodium-source"
    ./configure --prefix="$task_build/sodium-install" --disable-shared --enable-static --disable-dependency-tracking
    make -j "$task_jobs"
    make check -j "$task_jobs"
    make install
  )
fi
if [ ! -x "$task_build/install/bin/php" ]; then
  (
    cd "$task_build/php-source"
    if [ -f Makefile ] && [ "${KINGRT_CLEAN_PHP:-0}" = 1 ]; then make clean; fi
    LIBSODIUM_CFLAGS="-I$task_build/sodium-install/include" LIBSODIUM_LIBS="-L$task_build/sodium-install/lib -lsodium" \
      ./configure --prefix="$task_build/install" --disable-all --enable-cli --disable-cgi --disable-phpdbg --disable-opcache-jit --without-pear --with-sodium --enable-pcntl \
      --with-config-file-path=/kingrt/no-system-configuration --with-config-file-scan-dir=/kingrt/no-system-configuration
    make -j "$task_jobs"
    make install
  )
fi
"$task_build/install/bin/php" -n -r 'if (PHP_SAPI !== "cli" || !extension_loaded("sodium") || !function_exists("sodium_crypto_secretbox")) exit(1); echo PHP_VERSION, " sodium ready\n";'
echo "KINGRT_PHP_TOOLCHAIN_READY $task_build/install"
if [ ! -f "$task_build/openssl-install/lib/libcrypto.a" ]; then
  task_openssl_target=linux-x86_64
  case "$task_platform/$task_arch" in
    darwin/arm64) task_openssl_target=darwin64-arm64-cc ;;
    darwin/x64) task_openssl_target=darwin64-x86_64-cc ;;
    linux/arm64) task_openssl_target=linux-aarch64 ;;
  esac
  (
    cd "$task_build/openssl-source"
    ./Configure "$task_openssl_target" no-shared no-module no-tests --libdir=lib --prefix="$task_build/openssl-install" --openssldir="$task_build/openssl-install/ssl"
    make -j "$task_jobs"
    make install_sw
  )
fi
mkdir -p "$task_stage/bin" "$task_stage/ext" "$task_stage/licenses"
cp "$task_build/install/bin/php" "$task_stage/bin/php"
cp "$task_build/php-source/LICENSE" "$task_stage/licenses/PHP-LICENSE"
cp "$task_build/sodium-source/LICENSE" "$task_stage/licenses/libsodium-LICENSE"
cp "$task_build/openssl-source/LICENSE.txt" "$task_stage/licenses/OpenSSL-LICENSE.txt"
echo "Minimal PHP ready: $task_build/install/bin/php"
echo "King extension must now be built against $task_build/install/bin/phpize and php-config."
echo "Static SSL prefix: $task_build/openssl-install"
echo "Stage the actual extension at $task_stage/ext/king.so, then run node desktop/runtime/seal.cjs."

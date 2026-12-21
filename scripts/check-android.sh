#!/usr/bin/env bash
# Run inside the disposable, sanitized checkout after the web build.
set -euo pipefail
export ANDROID_HOME=${ANDROID_HOME:-$HOME/Android/Sdk}
test -d "$ANDROID_HOME/platforms/android-35"
node_modules/.bin/cap sync android
cd android
bash gradlew --no-daemon --max-workers=2 :app:compileDebugJavaWithJavac :app:testDebugUnitTest

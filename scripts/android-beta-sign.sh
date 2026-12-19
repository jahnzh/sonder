#!/usr/bin/env bash
# Sign only an already assembled beta APK with the persistent beta-only identity.
set -euo pipefail
umask 077
BETA_STAGE=${1:?Expected a private beta build stage}
BETA_VERSION=${2:?Expected a beta version}
[[ $BETA_STAGE =~ ^/home/jahn/sonder-ci-tmp/sonder-beta-stage\.[A-Za-z0-9]+$ ]] || { echo 'Invalid beta build stage' >&2; exit 1; }
[[ $BETA_VERSION =~ ^[1-9][0-9]*$ && $BETA_VERSION -le 2100000000 ]] || { echo 'Invalid beta version' >&2; exit 1; }
[[ -d $BETA_STAGE && ! -L $BETA_STAGE && $(stat -c '%u:%a' "$BETA_STAGE") == "$EUID:700" ]] || { echo 'Beta build stage is not private' >&2; exit 1; }
BETA_KEYS="$HOME/.local/share/sonder-beta/signing"
BETA_TOOLS="${ANDROID_HOME:?Android SDK is required}/build-tools/35.0.0"
[[ -d $BETA_KEYS && ! -L $BETA_KEYS && $(stat -c '%u:%a' "$BETA_KEYS") == "$EUID:700" ]] || { echo 'Beta signing state is unavailable or not private' >&2; exit 1; }
for BETA_FILE in beta.p12 password certificate.sha256; do
  BETA_PATH="$BETA_KEYS/$BETA_FILE"
  [[ -f $BETA_PATH && ! -L $BETA_PATH && $(stat -c '%u:%a:%h' "$BETA_PATH") == "$EUID:600:1" ]] || { echo 'Beta signing state is unavailable or not private' >&2; exit 1; }
done
BETA_CERT=$(tr '[:upper:]' '[:lower:]' < "$BETA_KEYS/certificate.sha256" | tr -d '\n')
[[ $BETA_CERT =~ ^[a-f0-9]{64}$ ]] || { echo 'Beta signing identity is invalid' >&2; exit 1; }
"$BETA_TOOLS/zipalign" -f 4 "$BETA_STAGE/unsigned.apk" "$BETA_STAGE/aligned.apk"
"$BETA_TOOLS/apksigner" sign --ks "$BETA_KEYS/beta.p12" --ks-key-alias sonder-beta --ks-pass "file:$BETA_KEYS/password" --out "$BETA_STAGE/signed.apk" "$BETA_STAGE/aligned.apk"
"$BETA_TOOLS/zipalign" -c 4 "$BETA_STAGE/signed.apk"
BETA_VERIFY=$("$BETA_TOOLS/apksigner" verify --print-certs "$BETA_STAGE/signed.apk")
mapfile -t BETA_SIGNERS < <(printf '%s\n' "$BETA_VERIFY" | sed -n 's/^Signer #[0-9][0-9]* certificate SHA-256 digest: //p' | tr '[:upper:]' '[:lower:]')
[[ ${#BETA_SIGNERS[@]} == 1 && ${BETA_SIGNERS[0]} == "$BETA_CERT" ]] || { echo 'Beta signing certificate did not match' >&2; exit 1; }
"$BETA_TOOLS/aapt" dump badging "$BETA_STAGE/signed.apk" > "$BETA_STAGE/badging.txt"
grep -Eq "^package: name='no[.]pecori[.]sonder[.]beta' versionCode='$BETA_VERSION'([[:space:]]|$)" "$BETA_STAGE/badging.txt" || { echo 'Signed APK has the wrong package or version' >&2; exit 1; }
grep -Fq "application-label:'Sonder Beta'" "$BETA_STAGE/badging.txt" || { echo 'Signed APK has the wrong label' >&2; exit 1; }
echo 'Beta package, version, label and signing certificate verified'

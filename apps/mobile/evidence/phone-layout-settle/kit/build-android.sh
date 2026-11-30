#!/usr/bin/env bash
# Bundle the fixture app for Android and install it as its own package.
# usage: build-android.sh <fixture dir> <bone|obsidian> <base apk> <work dir> <keystore> <adb serial> <adb host:port>
# The base APK is a Beeline release build whose applicationId is
# app.usebeeline.fontproof (24 characters). The copy is renamed, in place and
# at the same length, to app.usebeeline.settleprf, so it installs beside every
# other app on a shared emulator and never replaces one.
set -euo pipefail
fixture=$1 theme=$2 base=$3 work=$4 key=$5 serial=$6 hostport=$7
mobile=$(cd "$fixture/../../.." && pwd -P)
out="$work/$theme"; rm -rf "$out"; mkdir -p "$out"
(cd "$fixture" && EXPO_PUBLIC_PROOF_THEME=$theme NODE_ENV=production npx expo export:embed --platform android --dev false \
  --entry-file index.js --bundle-output "$out/index.js" --reset-cache > "$out.log" 2>&1)
"$mobile/node_modules/hermes-compiler/hermesc/linux64-bin/hermesc" -emit-binary -O -w -out "$out/index.android.bundle" "$out/index.js"
python3 - "$base" "$out/index.android.bundle" "$out/unsigned.apk" <<'PY'
import sys,zipfile
base,bundle,target=sys.argv[1:]
old,new='app.usebeeline.fontproof','app.usebeeline.settleprf'
assert len(old)==len(new)
src=zipfile.ZipFile(base)
with zipfile.ZipFile(target,'w') as dst:
    for info in src.infolist():
        if info.filename.startswith('META-INF/') and info.filename.split('.')[-1] in ('SF','RSA','EC','MF'): continue
        data=src.read(info.filename)
        if info.filename in ('AndroidManifest.xml','resources.arsc'):
            data=data.replace(old.encode('utf-16-le'),new.encode('utf-16-le'))
        if info.filename=='assets/index.android.bundle': data=open(bundle,'rb').read()
        dst.writestr(info,data,compress_type=info.compress_type)
PY
bt=/home/lunchbox/android-sdk/build-tools/36.0.0
"$bt/zipalign" -f -p 4 "$out/unsigned.apk" "$out/aligned.apk"
"$bt/apksigner" sign --ks "$key" --ks-pass pass:proofpass --out "$out/settle-$theme.apk" "$out/aligned.apk"
adb=(/home/lunchbox/android-sdk/platform-tools/adb -H "${hostport%:*}" -P "${hostport#*:}" -s "$serial")
"${adb[@]}" install -r "$out/settle-$theme.apk" >/dev/null
echo "installed $fixture ($theme)"

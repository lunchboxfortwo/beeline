"""Record the identity embedded in the IPA, before accepting any upload receipt."""
import argparse
import hashlib
import json
import plistlib
import re
import sys
import zipfile
from pathlib import Path


def record(ipa_path, output_path, version=None, build_number=None, runtime=None):
    root = Path(__file__).resolve().parents[2]
    if version is None:
        version = json.loads((root / "apps/mobile/package.json").read_text())["version"]
    if runtime is None:
        runtime = json.loads((root / "apps/mobile/native-fingerprint.json").read_text())["ios"]["runtimeVersion"]
    with zipfile.ZipFile(ipa_path) as archive:
        plists = [name for name in archive.namelist() if re.fullmatch(r"Payload/[^/]+\.app/Info\.plist", name)]
        if len(plists) != 1:
            raise ValueError("IPA must contain exactly one main app Info.plist")
        info = plistlib.loads(archive.read(plists[0]))
        expo = plistlib.loads(archive.read(plists[0].removesuffix("Info.plist") + "Expo.plist"))
    if info.get("CFBundleIdentifier") != "app.usebeeline.mobile":
        raise ValueError("IPA has the wrong iOS bundle identifier")
    if info.get("CFBundleShortVersionString") != version:
        raise ValueError(f"IPA version {info.get('CFBundleShortVersionString')!r} does not match {version}")
    actual_build = info.get("CFBundleVersion", "")
    if not isinstance(actual_build, str) or not re.fullmatch(r"\d+(\.\d+){0,2}", actual_build):
        raise ValueError("IPA has no valid build number")
    if build_number is not None and actual_build != build_number:
        raise ValueError(f"IPA build number {actual_build} does not match {build_number}")
    if expo.get("EXUpdatesRuntimeVersion") != runtime:
        raise ValueError(f"IPA runtime {expo.get('EXUpdatesRuntimeVersion')!r} does not match the release's iOS pin {runtime}")
    if not isinstance(info.get("NSPhotoLibraryUsageDescription"), str) or not info["NSPhotoLibraryUsageDescription"].strip():
        raise ValueError("IPA lacks NSPhotoLibraryUsageDescription; Apple rejects it with 90683")
    sha256 = hashlib.sha256(Path(ipa_path).read_bytes()).hexdigest()
    evidence = {
        "source": "local", "status": "FINISHED", "id": f"local-{sha256}",
        "artifacts": {"path": ipa_path}, "sha256": sha256,
        "bundleId": info["CFBundleIdentifier"], "appVersion": version,
        "buildNumber": actual_build, "runtimeVersion": runtime,
    }
    Path(output_path).write_text(json.dumps(evidence) + "\n")
    print(f"IPA verified: {evidence['bundleId']} {version} ({actual_build}), iOS runtime {runtime}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("ipa_path")
    parser.add_argument("output_path")
    parser.add_argument("--version")
    parser.add_argument("--build-number")
    parser.add_argument("--runtime")
    try:
        record(**vars(parser.parse_args()))
    except (ValueError, KeyError, OSError, zipfile.BadZipFile, plistlib.InvalidFileException) as error:
        sys.exit(str(error))

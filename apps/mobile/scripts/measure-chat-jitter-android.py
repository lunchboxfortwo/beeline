#!/usr/bin/env python3
"""Capture chat transitions on an existing emulator with a disposable Beeline fixture."""

import argparse
from dataclasses import dataclass
from io import BytesIO
import json
from pathlib import Path
import re
import shlex
import socket
import subprocess
import time
from uuid import uuid4
from xml.etree import ElementTree

from PIL import Image, ImageChops


CLIP_SECONDS = 7
PIXEL_THRESHOLD = 8


@dataclass
class Control:
    bounds: tuple[int, int, int, int]
    text: str

    @property
    def center(self):
        left, top, right, bottom = self.bounds
        return ((left + right) // 2, (top + bottom) // 2)


class Device:
    def __init__(self, args):
        self.args = args
        self.adb = ["adb", "-H", args.adb_host, "-P", str(args.adb_port), "-s", args.serial]
        self.remote = f"/data/local/tmp/chat-jitter-{uuid4().hex}"
        self.component = args.activity if "/" in args.activity else f"{args.package}/{args.activity}"

    def run(self, *argv, timeout=10, check=True):
        result = subprocess.run([*self.adb, *argv], capture_output=True, timeout=timeout)
        if check and result.returncode:
            raise RuntimeError(f"adb {argv[0]} failed: {result.stderr.decode(errors='replace').strip()}")
        return result.stdout

    def shell(self, *argv, **kwargs):
        return self.run("shell", shlex.join(map(str, argv)), **kwargs).decode(errors="replace")

    def open_link(self, route):
        result = self.shell("am", "start", "-W", "-a", "android.intent.action.VIEW",
                            "-d", f"beeline://{route}", "-p", self.args.package,
                            "-n", self.component)
        if "Status: ok" not in result or "Error:" in result:
            raise RuntimeError(f"Activity did not accept the deep link: {result.strip()}")

    def tap(self, control):
        self.shell("input", "tap", *control.center)

    def text(self, value):
        self.shell("input", "text", value.replace(" ", "%s"))

    def key(self, key):
        self.shell("input", "keyevent", key)

    def keyboard_open(self):
        state = self.shell("dumpsys", "input_method")
        return bool(re.search(r"\b(?:mInputShown|mIsInputViewShown)=true\b", state))

    def wait_keyboard(self, expected):
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            if self.keyboard_open() == expected:
                return
            time.sleep(0.25)
        raise RuntimeError(f"Keyboard did not become {'visible' if expected else 'hidden'}")

    def hierarchy(self):
        # Take snapshots only between clips, with a deadline on the device
        # as well as on adb. An active animation can prevent UIAutomator idle.
        xml_path = self.remote + ".xml"
        result = self.shell("timeout", "5", "uiautomator", "dump", xml_path, check=False)
        if "dumped to:" not in result:
            return None
        xml = self.shell("cat", xml_path)
        try:
            return ElementTree.fromstring(xml)
        except ElementTree.ParseError:
            return None

    def control(self, test_id, label=None):
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            hierarchy = self.hierarchy()
            if hierarchy is not None:
                for node in hierarchy.iter("node"):
                    owner = node.get("package")
                    resource = node.get("resource-id", "").split("/")[-1]
                    matches = resource == test_id or (
                        label is not None and node.get("content-desc") == label
                    )
                    if owner != self.args.package or not matches:
                        continue
                    match = re.fullmatch(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", node.get("bounds", ""))
                    if match:
                        bounds = tuple(map(int, match.groups()))
                        if bounds[0] < bounds[2] and bounds[1] < bounds[3]:
                            return Control(bounds, node.get("text", ""))
            time.sleep(0.25)
        raise RuntimeError(f"Missing visible Android control {test_id}")

    def screenshot(self, path):
        with Image.open(BytesIO(self.run("exec-out", "screencap", "-p"))) as shot:
            shot.save(path)

    def capture(self, name, out, action):
        directory = out / name
        directory.mkdir(exist_ok=False)
        remote_clip = self.remote + ".mp4"
        video = directory / "capture.mp4"
        self.screenshot(directory / "before.png")
        actions = []
        launch = time.monotonic()

        def act(label, operation):
            start = time.monotonic()
            operation()
            actions.append({
                "label": label,
                "startedMsAfterRecordCommand": round((start - launch) * 1000, 2),
                "finishedMsAfterRecordCommand": round((time.monotonic() - launch) * 1000, 2),
            })

        try:
            command = shlex.join(["screenrecord", "--time-limit", str(CLIP_SECONDS), remote_clip])
            with subprocess.Popen([*self.adb, "shell", command], stdout=subprocess.DEVNULL,
                                  stderr=subprocess.PIPE) as recording:
                try:
                    time.sleep(0.7)
                    if recording.poll() is not None:
                        raise RuntimeError(f"screenrecord exited before {name}")
                    action(act)
                    if time.monotonic() - launch >= CLIP_SECONDS:
                        raise RuntimeError(f"Action exceeded the recording window for {name}")
                    _, stderr = recording.communicate(timeout=CLIP_SECONDS + 5)
                    if recording.returncode != 0:
                        raise RuntimeError(f"screenrecord failed: {stderr.decode(errors='replace')}")
                finally:
                    if recording.poll() is None:
                        recording.kill()
                        recording.communicate(timeout=3)
                        # The remote recorder has its own time limit. Let it
                        # close the clip before removing the temporary path.
                        time.sleep(max(0, CLIP_SECONDS + 1 - (time.monotonic() - launch)))
            self.run("pull", remote_clip, str(video), timeout=30)
        finally:
            self.shell("rm", "-f", remote_clip, check=False)
        self.screenshot(directory / "after.png")
        frames = measure_video(video, directory)
        print(f"{name} ({len(frames)} video frames)", flush=True)
        return {
            "id": name,
            "actions": actions,
            "frames": frames,
            "video": f"{name}/capture.mp4",
            "beforePng": f"{name}/before.png",
            "afterPng": f"{name}/after.png",
        }


def media(*argv):
    result = subprocess.run(argv, capture_output=True, text=True, timeout=90)
    if result.returncode:
        raise RuntimeError(f"{argv[0]} failed: {result.stderr.strip()}")
    return result.stdout


def changed_pixels(previous, current):
    red, green, blue = ImageChops.difference(previous, current).split()
    delta = ImageChops.lighter(red, ImageChops.lighter(green, blue))
    changed = delta.point(lambda brightness: 255 if brightness > PIXEL_THRESHOLD else 0, mode="1")
    width, height = changed.size
    regions = {}
    for position, label in enumerate(("top", "middle", "bottom")):
        start, end = height * position // 3, height * (position + 1) // 3
        pixels = changed.crop((0, start, width, end)).histogram()[-1]
        regions[label] = round(pixels / (width * (end - start)), 5)
    return {"changedRegionFractions": regions, "changedBounds": changed.getbbox()}


def measure_video(video, out):
    pngs = out / "frames"
    pngs.mkdir()
    stamp_data = json.loads(media(
        "ffprobe", "-v", "error", "-select_streams", "v:0", "-show_frames",
        "-show_entries", "frame=pts_time", "-of", "json", str(video),
    ))
    timestamps = [float(frame["pts_time"]) for frame in stamp_data["frames"] if "pts_time" in frame]
    media("ffmpeg", "-v", "error", "-nostdin", "-threads", "2", "-i", str(video),
          "-map", "0:v:0", "-vsync", "vfr", "-threads", "2", str(pngs / "%06d.png"))
    files = sorted(pngs.glob("*.png"))
    if len(timestamps) < 2 or len(files) != len(timestamps) or any(
        previous >= current for previous, current in zip(timestamps, timestamps[1:])
    ):
        raise RuntimeError("Video timestamps and extracted PNGs do not form a complete ordered trace")

    metrics = []
    previous = None
    for index, (pts, path) in enumerate(zip(timestamps, files)):
        with Image.open(path) as image:
            current = image.convert("RGB")
        metrics.append({
            "index": index,
            "ptsMs": round(pts * 1000, 3),
            "deltaMs": round((pts - timestamps[index - 1]) * 1000, 3) if index else None,
            "png": f"frames/{path.name}",
            "width": current.width,
            "height": current.height,
            **(changed_pixels(previous, current) if previous else {}),
        })
        previous = current
    return metrics


def run_scenarios(device, args, out):
    chat = f"beeline/chat/{args.room_id}"
    if args.workspace_id:
        chat += f"?communityId={args.workspace_id}"
    device.open_link(f"review/{args.review_secret}")
    device.control("tab-chats", "Chats")

    def cold_open(act):
        act("open chat by deep link", lambda: device.open_link(chat))

    device.shell("am", "force-stop", args.package)
    samples = [device.capture("cold-open", out, cold_open)]
    back = device.control("chat-back", "Back")
    samples.append(device.capture("back-to-list", out, lambda act: act("tap Back", lambda: device.tap(back))))
    device.control("tab-chats", "Chats")
    device.open_link(chat)
    composer = device.control("chat-input", "Message")
    # A fixture may expose its placeholder as text. The post-typing and
    # post-send checks below use the unique input marker as evidence.
    original_text = composer.text

    if device.keyboard_open():
        device.key("KEYCODE_BACK")
        device.wait_keyboard(False)
        composer = device.control("chat-input", "Message")
    samples.append(device.capture("keyboard-open", out, lambda act: act("tap composer", lambda: device.tap(composer))))
    device.wait_keyboard(True)
    marker = f"Jitter {uuid4().hex[:8]}"

    def multiline(act):
        act("type first line", lambda: device.text(marker))
        act("insert newline", lambda: device.key("KEYCODE_ENTER"))
        act("type second line", lambda: device.text("second line of jitter capture"))

    samples.append(device.capture("multiline-type", out, multiline))
    draft = device.control("chat-input", "Message")
    if marker not in draft.text or "\n" not in draft.text:
        raise RuntimeError("The composer did not contain the multiline fixture draft")
    send = device.control("chat-send", "Send")
    samples.append(device.capture("multiline-send", out, lambda act: act("tap Send", lambda: device.tap(send))))
    cleared = device.control("chat-input", "Message")
    if marker in cleared.text or (cleared.text and cleared.text not in ("Message", original_text)):
        raise RuntimeError("The composer did not clear after send")
    if not device.keyboard_open():
        device.tap(cleared)
        device.wait_keyboard(True)
    samples.append(device.capture("keyboard-dismiss", out,
                                  lambda act: act("dismiss IME", lambda: device.key("KEYCODE_BACK"))))
    device.wait_keyboard(False)
    device.control("chat-input", "Message")
    return samples


def main():
    parser = argparse.ArgumentParser(description=__doc__, epilog=(
        "Use a dedicated fixture package signed in against a disposable server. "
        "Requires adb, ffmpeg, ffprobe and Pillow."
    ))
    parser.add_argument("--adb-host", required=True)
    parser.add_argument("--adb-port", type=int, required=True)
    parser.add_argument("--serial", required=True)
    parser.add_argument("--package", required=True)
    parser.add_argument("--activity", required=True)
    parser.add_argument("--review-secret", required=True)
    parser.add_argument("--room-id", required=True)
    parser.add_argument("--workspace-id", help="Workspace scope for the chat deep link")
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    if not 1 <= args.adb_port <= 65535:
        parser.error("--adb-port must be between 1 and 65535")
    if not re.fullmatch(r"[A-Za-z][\w]*(?:\.[A-Za-z][\w]*)+", args.package, re.ASCII):
        parser.error("--package must be an Android application ID")
    activity = args.activity.split("/", 1)
    if not re.fullmatch(r"[\w.$]+", activity[-1], re.ASCII) or (len(activity) == 2 and activity[0] != args.package):
        parser.error("--activity must belong to --package")
    if not re.fullmatch(r"[A-Za-z0-9_-]{24,128}", args.review_secret):
        parser.error("--review-secret must be a valid local review secret")
    for name in ("room_id", "workspace_id"):
        value = getattr(args, name)
        if value is not None and not re.fullmatch(r"[\da-fA-F]{8}(?:-[\da-fA-F]{4}){3}-[\da-fA-F]{12}", value):
            parser.error(f"--{name.replace('_', '-')} must be a UUID")

    device = Device(args)
    out = args.out.resolve()
    capture_started = False
    try:
        with socket.create_connection((args.adb_host, args.adb_port), timeout=3):
            pass
        if device.run("get-state").strip() != b"device" or device.shell("getprop", "ro.kernel.qemu").strip() != "1":
            raise RuntimeError("An online emulator on the specified ADB server is required")
        if not device.shell("pm", "path", args.package).startswith("package:"):
            raise RuntimeError("The specified fixture package is not installed")
        out.mkdir(parents=True, exist_ok=True)
        capture_started = True
        samples = run_scenarios(device, args, out)
        report = {
            "version": 1,
            "package": args.package,
            "roomId": args.room_id,
            "actionClock": "Host monotonic time relative to recorder command launch; includes ADB and encoder startup.",
            "frameClock": "Video presentation timestamp from ffprobe; independent of the host action clock.",
            "pixelThreshold": PIXEL_THRESHOLD,
            "samples": samples,
        }
        (out / "chat-jitter.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as error:
        parser.exit(1, str(error).replace(args.review_secret, "[review secret]") + "\n")
    finally:
        if capture_started:
            try:
                device.shell("rm", "-f", device.remote + ".xml", check=False)
            except (OSError, subprocess.SubprocessError):
                pass


if __name__ == "__main__":
    main()

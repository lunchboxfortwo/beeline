"""Collect Fly logs through the host's existing Trusty Squire MCP socket."""

import argparse
import calendar
from collections import defaultdict, deque
from contextlib import contextmanager
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
import fcntl
import json
import os
from pathlib import Path
import re
import socket
import sys
import tempfile
import time


REFERENCE = "vault://01KS0BKRYTVE9T9FAQQ31A4MK3/01KSZ6GERV5JYJVQJH4WZJBBCD/01KSZ6GES1CGAAS79PYYK8JFMM"
STAMP = re.compile(r"(20\d\d-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?Z")
COLOR = re.compile(r"\x1b\[[0-9;]*m")
BROKER_TIMEOUT = 10
MAX_FRAME = 8 * 1024 * 1024
RETRY_START = 30
RETRY_MAX = 300


class Failure(Exception):
    status = 1


class AuthFailure(Failure):
    status = 77


class BrokerFailure(Failure):
    pass


class Throttled(Failure):
    def __init__(self, headers):
        super().__init__("Fly or Trusty Squire returned HTTP 429.")
        self.retry_after = 0
        value = next((v for k, v in headers.items() if k.lower() == "retry-after"), "")
        if value.isdecimal():
            self.retry_after = int(value)
        elif value:
            try:
                self.retry_after = max(0, parsedate_to_datetime(value).timestamp() - time.time())
            except (TypeError, ValueError, OverflowError):
                pass


def broker_request(path, http):
    def send(peer, method, params=None, request_id=None):
        frame = {"jsonrpc": "2.0", "method": method}
        if params is not None:
            frame["params"] = params
        if request_id is not None:
            frame["id"] = request_id
        peer.sendall((json.dumps(frame) + "\n").encode())

    def response(peer, request_id):
        while True:
            while (end := buffered.find(b"\n")) < 0:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError()
                peer.settimeout(remaining)
                chunk = peer.recv(65536)
                if not chunk or len(buffered) + len(chunk) > MAX_FRAME:
                    raise BrokerFailure("Trusty Squire broker returned a missing or oversized MCP response.")
                buffered.extend(chunk)
            line = buffered[:end]
            del buffered[:end + 1]
            frame = json.loads(line)
            if frame.get("id") == request_id:
                return frame

    deadline = time.monotonic() + BROKER_TIMEOUT
    buffered = bytearray()
    try:
        with socket.socket(socket.AF_UNIX) as peer:
            peer.settimeout(BROKER_TIMEOUT)
            peer.connect(str(path))
            peer.sendall(b"beeline-log-collector\n")
            send(peer, "initialize", {
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "clientInfo": {"name": "beeline-log-collector", "version": "1"},
            }, 1)
            if "result" not in response(peer, 1):
                raise BrokerFailure("Trusty Squire broker refused MCP initialization.")
            send(peer, "notifications/initialized")
            send(peer, "tools/call", {
                "name": "use_credential",
                "arguments": {"reference": REFERENCE, "http": http},
            }, 2)
            reply = response(peer, 2)
    except OSError:
        raise BrokerFailure("Trusty Squire broker is unavailable or timed out.") from None
    except (ValueError, AttributeError):
        raise BrokerFailure("Trusty Squire broker returned invalid MCP data.") from None

    try:
        result = reply.get("result", {})
        if "error" in reply or result.get("isError"):
            # The MCP tool reports Squire API errors as text. Classify the
            # status without including response details in the journal.
            detail = result.get("content", [{}])[0].get("text", "")
            if re.search(r"(?<!\d)429(?!\d)|rate[_ -]limit", detail, re.I):
                raise Throttled({})
            if re.search(r"(?<!\d)5(?:00|02|03|04)(?!\d)", detail):
                raise Failure("Trusty Squire could not reach Fly.")
            raise AuthFailure("Trusty Squire refused the vaulted Fly request.")
        payload = result.get("structuredContent")
        if payload is None:
            payload = json.loads(result["content"][0]["text"])
        upstream = payload["response"]
        status = upstream["status"]
        if status in (401, 403):
            raise AuthFailure(f"Fly or Trusty Squire rejected authorization (HTTP {status}).")
        if status == 429:
            raise Throttled(upstream.get("headers", {}))
        if type(status) is not int or status != 200:
            raise Failure(f"Fly returned HTTP {status if type(status) is int else 'unknown'}.")
        if upstream.get("truncated"):
            raise Failure("Trusty Squire truncated the Fly response.")
        return json.loads(upstream["body"])
    except (AttributeError, IndexError, KeyError, TypeError, ValueError):
        raise Failure("Trusty Squire returned invalid Fly response data.") from None


def epoch_nanos(timestamp):
    match = STAMP.fullmatch(timestamp)
    if match is None:
        raise ValueError("invalid UTC timestamp")
    seconds = calendar.timegm(time.strptime(match[1], "%Y-%m-%dT%H:%M:%S"))
    return seconds * 1_000_000_000 + int((match[2] or "").ljust(9, "0"))


def raw_line(attrs):
    timestamp = attrs["timestamp"]
    nanos = epoch_nanos(timestamp)
    provider = (attrs.get("meta") or {}).get("event", {}).get("provider", "")
    instance = attrs["instance"]
    source = f"{provider}[{instance}]" if provider and instance else provider or instance
    prefix = f"{timestamp[:19]}Z {source} {attrs['region']} [{attrs['level']}]"
    message = attrs["message"]
    meta = attrs.get("meta") or {}
    http = meta.get("http") or {}
    request, response = http.get("request") or {}, http.get("response") or {}
    fields = (
        ("error.code", (meta.get("error") or {}).get("code")),
        ("error.message", (meta.get("error") or {}).get("message")),
        ("request.method", request.get("method")),
        ("request.url", (meta.get("url") or {}).get("full")),
        ("request.id", request.get("id")),
        ("response.status", response.get("status_code")),
    )
    details = "".join(
        f'{key}={value if type(value) is int else json.dumps(value, ensure_ascii=False)} '
        for key, value in fields if value
    )
    return nanos, COLOR.sub("", f"{prefix}{details}{message}\n")


def logs(path, app, cursor):
    http = {
        "method": "GET",
        "url": f"https://api.fly.io/api/v1/apps/{app}/logs",
        "headers": {"Authorization": "${SECRET}"},
        "query": {"next_token": cursor} if cursor else {},
    }
    body = broker_request(path, http)
    try:
        records = sorted(
            (raw_line(item["attributes"]) for item in body["data"]), key=lambda record: record[0]
        )
        following = body.get("meta", {}).get("next_token") or cursor
        if following and (not isinstance(following, str) or not following.isdecimal()):
            raise ValueError("invalid cursor")
        if following and cursor and int(following) < int(cursor):
            raise ValueError("cursor moved backward")
        if records and not following:
            raise ValueError("page did not return a cursor")
        return records, following
    except (AttributeError, KeyError, TypeError, ValueError):
        raise Failure("Fly returned an invalid log page or cursor.") from None


def running_machines(path, app):
    try:
        body = broker_request(path, {
            "method": "GET",
            "url": f"https://api.machines.dev/v1/apps/{app}/machines",
            "headers": {"Authorization": "Bearer ${SECRET}"},
        })
    except (AuthFailure, BrokerFailure, Throttled):
        raise
    except Failure:
        return None
    if not isinstance(body, list) or any(
        not isinstance(item, dict) or not isinstance(item.get("state"), str) for item in body
    ):
        return None
    return any(item["state"] == "started" for item in body)


def report(directory, message):
    print(message, file=sys.stderr, flush=True)
    errors = directory / "collector.err"
    try:
        with raw_lock(directory):
            with errors.open("a", encoding="utf-8") as stream:
                print(time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), message, file=stream)
            if errors.stat().st_size > 1_048_576:
                with errors.open(encoding="utf-8") as stream:
                    recent = deque(stream, maxlen=1000)
                atomic_write(errors, recent)
    except OSError:
        pass  # The journal still has the diagnostic.


def atomic_write(path, lines):
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as file:
        pending = Path(file.name)
        try:
            file.writelines(lines)
            file.flush()
            os.fsync(file.fileno())
            pending.replace(path)
        finally:
            pending.unlink(missing_ok=True)


@contextmanager
def raw_lock(directory):
    with (directory / ".raw.lock").open("a") as locked:
        fcntl.flock(locked, fcntl.LOCK_EX)
        yield


def raw_records(path):
    record = []
    with path.open(encoding="utf-8", errors="replace") as stream:
        for line in stream:
            stamp, _, _ = line.partition(" ")
            if STAMP.fullmatch(stamp) and record:
                yield "".join(record)
                record.clear()
            record.append(line)
    if record:
        yield "".join(record)


def watermark(directory):
    for day in sorted(directory.glob("20*.log"), reverse=True):
        last = ""
        seen = set()
        for line in raw_records(day):
            stamp = line.partition(" ")[0]
            if STAMP.fullmatch(stamp):
                if stamp != last:
                    seen.clear()
                    last = stamp
                seen.add(line)
        if last:
            return last, seen
    return "", set()


def day_inode(directory, timestamp):
    if timestamp:
        try:
            return (directory / f"{timestamp[:10]}.log").stat().st_ino
        except FileNotFoundError:
            pass
    return None


def append_live(directory, records, last, seen):
    by_day = defaultdict(list)
    for _, line in records:
        stamp = line[:20]
        if stamp < last or (stamp == last and line in seen):
            continue
        if stamp > last:
            seen.clear()
            last = stamp
        seen.add(line)
        by_day[stamp[:10]].append(line)
    for day, lines in by_day.items():
        with (directory / f"{day}.log").open("a", encoding="utf-8") as stream:
            stream.writelines(lines)
            stream.flush()
            os.fsync(stream.fileno())
    return last


def prune(directory):
    cutoff = time.time() - 8 * 86400
    for day in directory.glob("20*.log"):
        if day.stat().st_mtime < cutoff:
            day.unlink()


def positive_seconds(text):
    value = float(text)
    if not 0 < value < float("inf"):
        raise ValueError()
    return value


def collect(path, app, directory):
    interval = positive_seconds(os.getenv("LOG_COLLECT_PAUSE_SECONDS", "15"))
    max_age = positive_seconds(os.getenv("LOG_COLLECT_MAX_AGE_SECONDS", "900"))
    machine_interval = positive_seconds(os.getenv("LOG_COLLECT_MACHINE_POLL_SECONDS", "60"))
    grace = positive_seconds(os.getenv("LOG_COLLECT_STARTUP_GRACE_SECONDS", "30"))
    cursor_file = directory / ".cursor"
    with raw_lock(directory):
        cursor = cursor_file.read_text().strip() if cursor_file.exists() else ""
        last, seen = watermark(directory)
        last_inode = day_inode(directory, last)
    if cursor and not cursor.isdecimal():
        raise Failure("The saved Fly log cursor is invalid.")
    now = time.time()
    last_at = epoch_nanos(last) / 1e9 if last else now
    freshness_at = last_at + max_age
    if freshness_at <= now:
        freshness_at = now + grace
    poll_at = 0
    backoff = RETRY_START
    idle = False
    prune_at = 0
    while True:
        now = time.time()
        if now >= poll_at:
            try:
                records, following = logs(path, app, cursor)
            except Throttled as error:
                wait = max(backoff, error.retry_after)
                report(directory, f"{error} Retrying in {wait:g} seconds.")
                poll_at = time.time() + wait
                freshness_at = max(freshness_at, poll_at)
                backoff = min(2 * backoff, RETRY_MAX)
                continue
            with raw_lock(directory):
                if records and day_inode(directory, last) != last_inode:
                    last, seen = watermark(directory)
                written = append_live(directory, records, last, seen)
                last_inode = day_inode(directory, written)
                if following and following != cursor:
                    atomic_write(cursor_file, [following, "\n"])
                if now >= prune_at:
                    prune(directory)
                    prune_at = now + 3600
            if written != last:
                last = written
                last_at = epoch_nanos(last) / 1e9
                freshness_at = max(freshness_at, last_at + max_age)
                if last_at + max_age > now:
                    idle = False
            cursor = following
            poll_at = time.time() + interval
            backoff = RETRY_START
        now = time.time()
        if now >= freshness_at:
            try:
                running = running_machines(path, app)
            except Throttled as error:
                report(directory, str(error))
                freshness_at = now + max(RETRY_START, error.retry_after)
                poll_at = max(poll_at, freshness_at)
                continue
            if running is None:
                report(directory, f"Raw logs for {app} are stale (last timestamp: {last or 'none'}); "
                                  "could not check whether Fly Machines are running.")
                freshness_at = now + machine_interval
            elif not running:
                idle = True
                freshness_at = now + machine_interval
            elif idle:
                idle = False
                last_at = now
                freshness_at = now + max_age
            else:
                age = int(now - last_at)
                raise Failure(f"Raw logs for {app} are stale: {age} seconds without a fresh entry "
                              f"while Fly Machines are running (limit {max_age:g} seconds, "
                              f"last timestamp: {last or 'none'}).")
        time.sleep(max(0, min(poll_at, freshness_at) - time.time()))


def merge_day(directory, fetched):
    target = directory / fetched.name
    with raw_lock(directory):
        original = list(raw_records(target)) if target.exists() else []
        # Keep the existing records first when timestamps tie, including any
        # legacy continuation lines. Order distinct records by UTC second.
        seen = set(original)
        records = original + [line for line in dict.fromkeys(raw_records(fetched)) if line not in seen]
        atomic_write(target, sorted(records, key=lambda line: line.partition(" ")[0]))


def backfill(path, app, directory, start):
    interval = positive_seconds(os.getenv("LOG_COLLECT_BACKFILL_PAUSE_SECONDS", "5"))
    start_ns = epoch_nanos(start)
    with raw_lock(directory):
        last, _ = watermark(directory)
    if not last or epoch_nanos(last) <= start_ns:
        raise Failure("Start live collection before backfilling the gap.")
    # Include both boundary seconds, merging by full record where they
    # overlap the old archive and the live collector.
    until_ns = epoch_nanos(last) + 1_000_000_000
    cursor = str(start_ns)
    first_ns = last_ns = None
    count = 0
    backoff = RETRY_START
    with tempfile.TemporaryDirectory(prefix=".backfill-", dir=directory) as scratch:
        stage = Path(scratch)
        pending = None
        while True:
            try:
                records, following = logs(path, app, cursor)
            except Throttled as error:
                wait = max(backoff, error.retry_after)
                report(directory, f"{error} Retrying backfill in {wait:g} seconds.")
                time.sleep(wait)
                backoff = min(2 * backoff, RETRY_MAX)
                continue
            backoff = RETRY_START
            for stamp, line in records:
                if not start_ns <= stamp < until_ns:
                    continue
                day = stage / f"{line[:10]}.log"
                if pending is not None and day != pending:
                    merge_day(directory, pending)
                    pending.unlink()
                pending = day
                with day.open("a", encoding="utf-8") as stream:
                    stream.write(line)
                first_ns = stamp if first_ns is None else min(first_ns, stamp)
                last_ns = stamp if last_ns is None else max(last_ns, stamp)
                count += 1
            if (records and records[-1][0] >= until_ns) or (not records and following == cursor):
                break
            if following == cursor:
                raise Failure("Fly replayed the backfill cursor without advancing.")
            cursor = following
            time.sleep(interval)
        if pending is not None:
            merge_day(directory, pending)
    if not count:
        print("Fly returned no records for the requested backfill window.")
        return
    first = datetime.fromtimestamp(first_ns / 1e9, timezone.utc).isoformat(timespec="seconds")
    last = datetime.fromtimestamp(last_ns / 1e9, timezone.utc).isoformat(timespec="seconds")
    print(f"Backfill read {count} records from {first} through {last} "
          f"({(last_ns - first_ns) / 3.6e12:.2f} hours between first and last record).")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("app")
    parser.add_argument("raw_dir", type=Path)
    parser.add_argument("--backfill-from", metavar="UTC_TIMESTAMP")
    args = parser.parse_args()
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]*", args.app):
        parser.error("invalid Fly app name")
    directory = args.raw_dir / args.app
    directory.mkdir(parents=True, exist_ok=True)
    path = Path(os.getenv("LOG_COLLECT_SQUIRE_SOCKET", Path.home() / ".trusty-squire/mcp.sock"))
    try:
        if args.backfill_from:
            backfill(path, args.app, directory, args.backfill_from)
        else:
            collect(path, args.app, directory)
    except ValueError:
        report(directory, "Invalid log collector timing or backfill timestamp.")
        return 1
    except OSError:
        report(directory, "Could not read or write the raw log archive.")
        return 1
    except Failure as error:
        report(directory, f"{args.app}: {error}")
        return error.status
    return 0


if __name__ == "__main__":
    sys.exit(main())

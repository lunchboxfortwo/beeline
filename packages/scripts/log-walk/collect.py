"""Collect Fly logs through the host's existing Trusty Squire MCP socket."""

import argparse
import calendar
from collections import Counter, defaultdict, deque
from contextlib import closing, contextmanager
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
import fcntl
from hashlib import sha256
import json
import os
from pathlib import Path
import pwd
import re
import socket
import sqlite3
import sys
import tempfile
import time
from typing import NamedTuple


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


class Event(NamedTuple):
    nanos: int
    identity: str
    line: str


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
    return COLOR.sub("", f"{prefix}{details}{message}\n")


def fly_event(item):
    attrs = item["attributes"]
    payload = json.dumps(item, sort_keys=True, separators=(",", ":")).encode()
    return Event(epoch_nanos(attrs["timestamp"]), sha256(payload).hexdigest(), raw_line(attrs))


def logs(path, app, cursor):
    http = {
        "method": "GET",
        "url": f"https://api.fly.io/api/v1/apps/{app}/logs",
        "headers": {"Authorization": "${SECRET}"},
        "query": {"next_token": cursor} if cursor else {},
    }
    body = broker_request(path, http)
    try:
        records = sorted((fly_event(item) for item in body["data"]), key=lambda event: event.nanos)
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
    return [item for item in body if item["state"] == "started"]


def machine_checks_pass(machine):
    checks = machine.get("checks")
    return isinstance(checks, list) and bool(checks) and all(
        isinstance(check, dict) and check.get("status") == "passing" for check in checks
    )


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
        for line in raw_records(day):
            stamp = line.partition(" ")[0]
            if STAMP.fullmatch(stamp):
                last = stamp
        if last:
            return last
    return ""


def sync_directory(directory):
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def line_hash(line):
    return sha256(line.encode()).digest()


class Archive:
    """Keep event identities beside the raw files. Call under the archive lock."""

    def __init__(self, directory, db):
        self.directory = directory
        self.db = db
        self.replacement = directory / ".merge.tmp"
        db.executescript("""
            PRAGMA foreign_keys = ON;
            CREATE TABLE IF NOT EXISTS days (day TEXT PRIMARY KEY);
            CREATE TABLE IF NOT EXISTS events (
                day TEXT REFERENCES days ON DELETE CASCADE, identity TEXT,
                PRIMARY KEY (day, identity)
            ) WITHOUT ROWID;
            CREATE TABLE IF NOT EXISTS legacy (
                day TEXT REFERENCES days ON DELETE CASCADE, hash BLOB, remaining INTEGER NOT NULL,
                PRIMARY KEY (day, hash)
            ) WITHOUT ROWID;
            CREATE TABLE IF NOT EXISTS pending (
                day TEXT PRIMARY KEY, offset INTEGER, content BLOB
            );
        """)

    def recover(self):
        pending = self.db.execute("SELECT day, offset, content FROM pending").fetchone()
        if pending is None:
            return
        day, offset, content = pending
        target = self.directory / f"{day}.log"
        if offset is None:
            if self.replacement.exists():
                self.replacement.replace(target)
            elif not target.exists():
                raise Failure("The pending raw log merge is missing.")
        else:
            with target.open("r+b" if offset or target.exists() else "w+b") as stream:
                if stream.seek(0, os.SEEK_END) < offset:
                    raise Failure("The raw log changed before a pending append could finish.")
                stream.seek(offset)
                stream.write(content)
                stream.truncate()
                stream.flush()
                os.fsync(stream.fileno())
        sync_directory(self.directory)
        with self.db:
            self.db.execute("DELETE FROM pending WHERE day = ?", (day,))

    def add(self, day, events, *, merge=False):
        target = self.directory / f"{day}.log"
        with self.db:
            if not target.exists():
                self.db.execute("DELETE FROM days WHERE day = ?", (day,))
            new_day = self.db.execute("INSERT OR IGNORE INTO days VALUES (?)", (day,)).rowcount
            if new_day and target.exists():
                existing = Counter(line_hash(line) for line in raw_records(target))
                self.db.executemany(
                    "INSERT INTO legacy VALUES (?, ?, ?)",
                    ((day, digest, count) for digest, count in existing.items()),
                )
            lines = []
            for event in events:
                inserted = self.db.execute(
                    "INSERT OR IGNORE INTO events VALUES (?, ?)", (day, event.identity)
                ).rowcount
                if not inserted:
                    continue
                # A legacy raw record has no Fly identity. Match each copy
                # to at most one event so a distinct event can still be added.
                adopted = self.db.execute(
                    "UPDATE legacy SET remaining = remaining - 1 "
                    "WHERE day = ? AND hash = ? AND remaining > 0",
                    (day, line_hash(event.line)),
                ).rowcount
                if not adopted:
                    lines.append(event.line)
            if lines:
                # Commit the identities and the pending write together. A
                # restart can replay the append at its original offset or
                # finish the staged merge before reading the next cursor.
                if merge and target.exists():
                    lines = [*raw_records(target), *lines]
                    atomic_write(self.replacement, sorted(lines, key=lambda line: line.partition(" ")[0]))
                    sync_directory(self.directory)
                    offset, content = None, None
                else:
                    offset = target.stat().st_size if target.exists() else 0
                    content = "".join(lines).encode()
                self.db.execute("INSERT INTO pending VALUES (?, ?, ?)", (day, offset, content))
        self.recover()

    def append_live(self, records, last):
        by_day = defaultdict(list)
        for event in records:
            by_day[event.line[:10]].append(event)
        for day, events in by_day.items():
            self.add(day, events, merge=events[0].line[:20] < last)
        return max(last, records[-1].line[:20]) if records else last

    def prune(self):
        cutoff = time.time() - 8 * 86400
        for day in self.directory.glob("20*.log"):
            if day.stat().st_mtime < cutoff:
                day.unlink()
        with self.db:
            for (day,) in self.db.execute("SELECT day FROM days").fetchall():
                if not (self.directory / f"{day}.log").exists():
                    self.db.execute("DELETE FROM days WHERE day = ?", (day,))


def positive_seconds(text):
    value = float(text)
    if not 0 < value < float("inf"):
        raise ValueError()
    return value


def collect(path, app, directory, archive):
    interval = positive_seconds(os.getenv("LOG_COLLECT_PAUSE_SECONDS", "15"))
    max_age = positive_seconds(os.getenv("LOG_COLLECT_MAX_AGE_SECONDS", "900"))
    machine_interval = positive_seconds(os.getenv("LOG_COLLECT_MACHINE_POLL_SECONDS", "60"))
    grace = positive_seconds(os.getenv("LOG_COLLECT_STARTUP_GRACE_SECONDS", "30"))
    auth_grace = positive_seconds(os.getenv("LOG_COLLECT_AUTH_GRACE_SECONDS", "900"))
    cursor_file = directory / ".cursor"
    with raw_lock(directory):
        archive.recover()
        cursor = cursor_file.read_text().strip() if cursor_file.exists() else ""
        last = watermark(directory)
    if cursor and not cursor.isdecimal():
        raise Failure("The saved Fly log cursor is invalid.")
    now = time.time()
    last_ns = epoch_nanos(last) if last else 0
    last_at = last_ns / 1e9 if last else now
    freshness_at = last_at + max_age
    if freshness_at <= now:
        freshness_at = now + grace
    poll_at = 0
    backoff = RETRY_START
    auth_deadline = None
    idle = False
    prune_at = 0
    while True:
        now = time.time()
        try:
            if now >= poll_at:
                records, following = logs(path, app, cursor)
                with raw_lock(directory):
                    archive.recover()
                    last = archive.append_live(records, last)
                    if following and following != cursor:
                        atomic_write(cursor_file, [following, "\n"])
                    if now >= prune_at:
                        archive.prune()
                        prune_at = now + 3600
                cursor = following
                now = time.time()
                poll_at = now + interval
                if records and records[-1].nanos > last_ns:
                    last_ns = records[-1].nanos
                    last_at = last_ns / 1e9
                    if last_at + max_age <= now:
                        poll_at = now
                        freshness_at = max(freshness_at, now + interval)
                    else:
                        freshness_at = max(freshness_at, last_at + max_age)
                        idle = False
            if now >= freshness_at:
                running = running_machines(path, app)
                if running is None:
                    report(directory, f"Raw logs for {app} are stale (last timestamp: {last or 'none'}); "
                                      "could not check whether Fly Machines are running.")
                    freshness_at = now + machine_interval
                elif not running:
                    idle = True
                    freshness_at = now + machine_interval
                elif app == "beeline-voice-livekit" and all(machine_checks_pass(machine) for machine in running):
                    # Idle LiveKit may stay quiet. Recheck health without advancing the log watermark.
                    idle = False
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
        except (AuthFailure, BrokerFailure, Throttled) as error:
            wait = backoff
            if isinstance(error, AuthFailure):
                monotonic_now = time.monotonic()
                if auth_deadline is None:
                    auth_deadline = monotonic_now + auth_grace
                if monotonic_now >= auth_deadline:
                    raise
                wait = min(wait, auth_deadline - monotonic_now)
            else:
                auth_deadline = None
                if isinstance(error, Throttled):
                    wait = max(wait, error.retry_after)
            report(directory, f"{error} Retrying in {wait:g} seconds.")
            retry_at = time.time() + wait
            poll_at = max(poll_at, retry_at)
            freshness_at = max(freshness_at, retry_at)
            backoff = min(2 * backoff, RETRY_MAX)
        else:
            backoff = RETRY_START
            auth_deadline = None
        time.sleep(max(0, min(poll_at, freshness_at) - time.time()))


def merge_day(archive, fetched):
    with raw_lock(archive.directory), fetched.open(encoding="utf-8") as stream:
        archive.recover()
        archive.add(fetched.stem, (Event(*json.loads(line)) for line in stream), merge=True)


def backfill(path, app, directory, archive, start):
    interval = positive_seconds(os.getenv("LOG_COLLECT_BACKFILL_PAUSE_SECONDS", "5"))
    start_ns = epoch_nanos(start)
    with raw_lock(directory):
        archive.recover()
        last = watermark(directory)
    if not last or epoch_nanos(last) <= start_ns:
        raise Failure("Start live collection before backfilling the gap.")
    # Include both boundary seconds, matching event identities where they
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
            for event in records:
                stamp = event.nanos
                if not start_ns <= stamp < until_ns:
                    continue
                day = stage / f"{event.line[:10]}.jsonl"
                if pending is not None and day != pending:
                    merge_day(archive, pending)
                    pending.unlink()
                pending = day
                with day.open("a", encoding="utf-8") as stream:
                    stream.write(json.dumps(event) + "\n")
                first_ns = stamp if first_ns is None else min(first_ns, stamp)
                last_ns = stamp if last_ns is None else max(last_ns, stamp)
                count += 1
            if (records and records[-1].nanos >= until_ns) or (not records and following == cursor):
                break
            if following == cursor:
                raise Failure("Fly replayed the backfill cursor without advancing.")
            cursor = following
            time.sleep(interval)
        if pending is not None:
            merge_day(archive, pending)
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
    socket_override = os.environ.get("LOG_COLLECT_SQUIRE_SOCKET")
    # The broker runs as the host user even when a review gives the collector a private HOME.
    path = (Path(socket_override) if socket_override is not None else
            Path(pwd.getpwuid(os.getuid()).pw_dir) / ".trusty-squire/mcp.sock")
    try:
        with closing(sqlite3.connect(directory / ".events.sqlite3")) as db:
            with raw_lock(directory):
                archive = Archive(directory, db)
            if args.backfill_from:
                backfill(path, args.app, directory, archive, args.backfill_from)
            else:
                collect(path, args.app, directory, archive)
    except ValueError:
        report(directory, "Invalid log collector timing or backfill timestamp.")
        return 1
    except (OSError, sqlite3.Error):
        report(directory, "Could not read or write the raw log archive.")
        return 1
    except Failure as error:
        report(directory, f"{args.app}: {error}")
        return error.status
    return 0


if __name__ == "__main__":
    sys.exit(main())

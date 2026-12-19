#!/usr/bin/env python3
"""Allocate persistent beta-only Android version codes under an exclusive lock."""
import fcntl
import os
import re
import stat
import subprocess
import sys
import tempfile

PACKAGE = "no.pecori.sonder.beta"
MAX_VERSION = 2_100_000_000


def private_directory(path):
    info = os.lstat(path)
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o700:
        raise ValueError("Beta signing state is not private")


def private_open(path, flags, limit):
    fd = os.open(path, flags | os.O_NOFOLLOW, 0o600)
    info = os.fstat(fd)
    if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid()
            or stat.S_IMODE(info.st_mode) != 0o600 or info.st_nlink != 1 or info.st_size > limit):
        os.close(fd)
        raise ValueError("Beta signing state is not private")
    return fd


def tool(command, *args):
    result = subprocess.run([command, *args], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, timeout=60, check=True, text=True)
    return result.stdout


def baseline_version(key_dir, tool_dir, baseline):
    if not baseline:
        raise ValueError("A previously signed beta APK is required to initialize the version counter")
    fd = private_open(baseline, os.O_RDONLY, 256 * 1024 * 1024)
    os.close(fd)
    fd = private_open(os.path.join(key_dir, "certificate.sha256"), os.O_RDONLY, 128)
    with os.fdopen(fd, "r", encoding="ascii") as source:
        expected = source.read().strip().lower()
    if not re.fullmatch(r"[a-f0-9]{64}", expected):
        raise ValueError("Beta signing state is invalid")
    badging = tool(os.path.join(tool_dir, "aapt"), "dump", "badging", baseline)
    certs = tool(os.path.join(tool_dir, "apksigner"), "verify", "--print-certs", baseline)
    package = re.search(r"^package: name='([^']+)' versionCode='([0-9]+)'", badging, re.MULTILINE)
    digests = re.findall(r"^Signer #\d+ certificate SHA-256 digest: ([0-9a-fA-F]{64})$", certs, re.MULTILINE)
    if not package or package.group(1) != PACKAGE or len(digests) != 1 or digests[0].lower() != expected:
        raise ValueError("The baseline is not signed with the beta identity")
    version = int(package.group(2))
    if version < 1 or version >= MAX_VERSION:
        raise ValueError("The baseline beta version is invalid")
    return version


def allocate_version(key_dir, tool_dir, baseline):
    private_directory(key_dir)
    lock = private_open(os.path.join(key_dir, "version.lock"), os.O_RDWR | os.O_CREAT, 128)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX)
        state = os.path.join(key_dir, "version-code")
        try:
            fd = private_open(state, os.O_RDONLY, 32)
        except FileNotFoundError:
            last = baseline_version(key_dir, tool_dir, baseline)
        else:
            with os.fdopen(fd, "r", encoding="ascii") as source:
                value = source.read().strip()
            if not re.fullmatch(r"[1-9][0-9]*", value):
                raise ValueError("Beta version state is invalid")
            last = int(value)
        if last >= MAX_VERSION:
            raise ValueError("No beta version codes remain")
        version = last + 1
        fd, temporary = tempfile.mkstemp(prefix=".version-", dir=key_dir)
        try:
            with os.fdopen(fd, "w", encoding="ascii") as output:
                output.write(f"{version}\n")
                output.flush()
                os.fsync(output.fileno())
            os.replace(temporary, state)
            directory = os.open(key_dir, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(directory)
            finally:
                os.close(directory)
        finally:
            if os.path.exists(temporary):
                os.unlink(temporary)
        return version
    finally:
        os.close(lock)


if __name__ == "__main__":
    try:
        if len(sys.argv) != 4:
            raise ValueError("Expected beta state, Android tools and optional baseline")
        print(allocate_version(sys.argv[1], sys.argv[2], sys.argv[3] or None))
    except (OSError, ValueError, subprocess.SubprocessError):
        print("Could not allocate a beta version from the private signing state.", file=sys.stderr)
        sys.exit(1)

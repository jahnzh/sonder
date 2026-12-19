#!/usr/bin/env python3
"""Verify the beta on an explicitly named, disposable Android emulator only."""
import argparse
import os
from pathlib import Path
import re
import subprocess
import sys
import time

parser = argparse.ArgumentParser()
parser.add_argument('--adb-port', type=int, required=True)
parser.add_argument('--console-port', type=int, required=True)
parser.add_argument('--stable-apk', type=Path, required=True)
parser.add_argument('--old-beta-apk', type=Path, required=True)
parser.add_argument('--new-beta-apk', type=Path, required=True)
parser.add_argument('--checkout', type=Path, required=True)
parser.add_argument('--webview-script', type=Path, default=Path(__file__).with_name('android-beta-webview.mjs'))
parser.add_argument('--screenshot', type=Path)
args = parser.parse_args()
if os.environ.get('SONDER_BETA_DISPOSABLE_EMULATOR') != '1':
    raise SystemExit('The disposable emulator opt-in is required')
if not (1024 <= args.adb_port <= 65535 and 5554 <= args.console_port <= 5680 and args.console_port % 2 == 0):
    raise SystemExit('Invalid isolated emulator ports')
os.environ.pop('ADB_TRACE', None)
os.environ.pop('ADB_SERVER_SOCKET', None)
os.environ.pop('ANDROID_SERIAL', None)
serial = 'emulator-' + str(args.console_port)
adb_server = ['adb', '-P', str(args.adb_port)]
adb = adb_server + ['-s', serial]


def run(command, *, stdin=None, timeout=45, check=True, env=None):
    result = subprocess.run(command, input=stdin, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                            text=True, timeout=timeout, env=env)
    if check and result.returncode:
        raise RuntimeError('An isolated emulator check failed')
    return result


def verify_emulator():
    listener = run(['ss', '-H', '-ltn', 'sport', '=', ':' + str(args.adb_port)]).stdout.splitlines()
    if not listener or any(not (row.split()[3].startswith('127.') or row.split()[3].startswith('[::1]')) for row in listener):
        raise RuntimeError('The test ADB listener is not loopback-only')
    rows = run(adb_server + ['devices']).stdout.splitlines()[1:]
    devices = [row.split() for row in rows if row.strip()]
    if devices != [[serial, 'device']]:
        raise RuntimeError('The test ADB server must contain only the explicitly selected emulator')
    if run(adb + ['shell', 'getprop', 'ro.kernel.qemu']).stdout.strip() != '1':
        raise RuntimeError('The selected target is not an emulator')
    name = run(adb + ['emu', 'avd', 'name']).stdout.splitlines()
    if not name or name[0].strip() != 'sonder_beta_private':
        raise RuntimeError('The selected emulator is not the disposable test fixture')


def apk_info(apk):
    tools = Path(os.environ['ANDROID_HOME']) / 'build-tools' / '35.0.0'
    badging = run([str(tools / 'aapt'), 'dump', 'badging', str(apk)]).stdout
    match = re.search(r"^package: name='([^']+)' versionCode='([0-9]+)'", badging, re.MULTILINE)
    certs = re.findall(r'Signer #\d+ certificate SHA-256 digest: ([0-9a-fA-F]{64})',
                       run([str(tools / 'apksigner'), 'verify', '--print-certs', str(apk)]).stdout)
    if not match or len(certs) != 1:
        raise RuntimeError('Could not verify an emulator fixture APK')
    return match.group(1), int(match.group(2)), certs[0].lower()


def install(apk, label):
    started = time.monotonic()
    result = run(adb + ['install', '-r', str(apk)], timeout=120)
    if 'Success' not in result.stdout:
        raise RuntimeError('Fixture installation did not succeed')
    return label, round((time.monotonic() - started) * 1000)


def webview(package, phase):
    result = run(adb + ['shell', 'am', 'start', '-n', package + '/no.pecori.sonder.MainActivity'])
    if 'Error' in result.stdout:
        raise RuntimeError('Fixture activity did not start')
    pid = ''
    for _ in range(30):
        found = run(adb + ['shell', 'pidof', package], timeout=5, check=False).stdout.split()
        if len(found) == 1 and found[0].isdigit():
            pid = found[0]
            break
        time.sleep(1)
    if not pid:
        raise RuntimeError('Fixture process did not start')
    forward = run(adb + ['forward', 'tcp:0', 'localabstract:webview_devtools_remote_' + pid]).stdout.strip()
    if not forward.isdigit():
        raise RuntimeError('Could not attach to the fixture WebView')
    env = os.environ.copy()
    env['BETA_CHECKOUT'] = str(args.checkout)
    try:
        result = run(['node', str(args.webview_script), forward, phase],
                     timeout=85, env=env, check=False)
        if result.returncode:
            known = {'bridge unavailable', 'unexpected app identity', 'fixture database unavailable', 'fixture database operation failed',
                     'fixture database transaction failed', 'saved native setting changed', 'saved web storage changed',
                     'saved web database changed', 'saved native file changed', 'stable authentication changed',
                     'stable identity changed', 'stable server setting changed',
                     'synthetic audio did not play', 'could not prepare synthetic audio', 'could not start synthetic audio', 'the sign-in UI did not render', 'unexpected login request',
                     'synthetic login did not complete', 'WebView fixture check failed', 'WebView did not become available',
                     'WebView TypeError', 'WebView ReferenceError', 'WebView NotAllowedError', 'WebView SecurityError'}
            detail = result.stderr.strip()
            if detail not in known:
                if 'MODULE_NOT_FOUND' in detail or 'ERR_MODULE_NOT_FOUND' in detail: detail = 'test dependency unavailable'
                elif 'SyntaxError' in detail: detail = 'test script syntax error'
                elif detail == 'WebView debugger timed out': pass
                else:
                    # This emulator has only synthetic data. Still redact fixture values,
                    # addresses and paths before emitting a short diagnostic.
                    detail = re.sub(r'(?i)synthetic[-a-z0-9_]+', '[fixture]', detail)
                    detail = re.sub(r'(?:https?://|file://|/home/)\S+', '[path]', detail)
                    detail = re.sub(r'(?:\d{1,3}\.){3}\d{1,3}|\b[0-9a-fA-F]{32,}\b', '[redacted]', detail)
                    detail = ' '.join(detail.splitlines()[:3])[:300] or 'unclassified test helper failure'
            raise RuntimeError('WebView phase failed: ' + phase + ' (' + detail + ')')
    finally:
        run(adb + ['forward', '--remove', 'tcp:' + forward], check=False)


def no_canary_in_log(*canaries):
    # Examine logcat in memory; never print or persist its contents.
    log = run(adb + ['logcat', '-d', '-v', 'brief', '*:V'], timeout=30).stdout
    return all(canary not in log for canary in canaries)


try:
    verify_emulator()
    stable = apk_info(args.stable_apk)
    old = apk_info(args.old_beta_apk)
    new = apk_info(args.new_beta_apk)
    if stable[0] != 'no.pecori.sonder' or old[0] != 'no.pecori.sonder.beta' or new[0] != old[0]:
        raise RuntimeError('Unexpected fixture package')
    if old[2] != new[2] or old[2] == stable[2] or new[1] <= old[1]:
        raise RuntimeError('The beta signing identity or version is incompatible')
    timings = [install(args.stable_apk, 'stable fixture install')]
    # Configure an inert emulator-loopback origin before starting stable: it must never contact production.
    run(adb + ['shell', 'run-as', 'no.pecori.sonder', 'mkdir', '-p', 'shared_prefs'])
    xml = ('<?xml version="1.0" encoding="utf-8"?><map>'
           '<string name="sonder-server-origin">https://127.0.0.1:9</string>'
           '<string name="sonder-auth-token">synthetic-stable-session</string>'
           '<string name="sonder-device-id">stable_fixture_identity_123456789</string></map>')
    run(adb + ['shell', '-T', 'run-as', 'no.pecori.sonder', 'tee', 'shared_prefs/CapacitorStorage.xml'], stdin=xml)
    saved = run(adb + ['shell', 'run-as', 'no.pecori.sonder', 'cat', 'shared_prefs/CapacitorStorage.xml']).stdout
    if saved != xml:
        raise RuntimeError('Could not isolate the stable fixture from the production server')
    webview('no.pecori.sonder', 'stable-write')
    time.sleep(3)  # Let WebView flush its synthetic local storage before stopping the fixture.
    run(adb + ['shell', 'am', 'force-stop', 'no.pecori.sonder'])
    webview('no.pecori.sonder', 'stable-read')
    run(adb + ['shell', 'am', 'force-stop', 'no.pecori.sonder'])
    timings.append(install(args.old_beta_apk, 'initial beta install'))
    run(adb + ['logcat', '-c'])
    webview('no.pecori.sonder.beta', 'beta-write')
    if no_canary_in_log('synthetic-control-canary'):
        raise RuntimeError('The synthetic logging control did not detect the old beta issue')
    timings.append(install(args.new_beta_apk, 'beta update'))
    run(adb + ['logcat', '-c'])
    webview('no.pecori.sonder.beta', 'beta-read')
    if args.screenshot:
        webview('no.pecori.sonder.beta', 'beta-ui')
        image = subprocess.run(adb + ['exec-out', 'screencap', '-p'], stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=20)
        if image.returncode or not image.stdout.startswith(b'\x89PNG\r\n\x1a\n'):
            raise RuntimeError('Could not capture the rendered beta fixture')
        args.screenshot.write_bytes(image.stdout)
        args.screenshot.chmod(0o600)
    webview('no.pecori.sonder.beta', 'beta-login')
    if not no_canary_in_log('synthetic-login-canary', 'synthetic-session-canary', 'synthetic-playback-canary'):
        raise RuntimeError('A synthetic login or playback credential appeared in the corrected beta log')
    webview('no.pecori.sonder', 'stable-read')
    print('Rendered beta sign-in, synthetic login and playback, quiet logs, stable isolation and beta update retention passed.')
    for label, elapsed in timings:
        print(f'{label}: {elapsed} ms')
except (OSError, subprocess.TimeoutExpired):
    print('Android beta emulator test: a required tool or operation was unavailable', file=sys.stderr)
    sys.exit(1)
except RuntimeError as error:
    print('Android beta emulator test:', str(error), file=sys.stderr)
    sys.exit(1)

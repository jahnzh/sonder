// A live session can only touch the explicitly selected, already verified beta.
// Identifiers and the session capability stay in memory and never enter output.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readSelectedDevice } from './android-beta-device.mjs';
import { executeLiveOperation, finishLiveOperation, inspectLiveOperation, prepareLiveOperation } from './android-beta-live-operation.mjs';

const PACKAGE = 'no.pecori.sonder.beta';
const CAPABILITY = /^[a-f0-9]{64}$/;

function adb(port, args, options = {}) {
  const env = { ...process.env };
  for (const name of ['ADB_TRACE', 'ADB_SERVER_SOCKET', 'ANDROID_ADB_SERVER_ADDRESS', 'ANDROID_ADB_SERVER_PORT', 'ANDROID_SERIAL']) delete env[name];
  const result = spawnSync('adb', ['-H', '127.0.0.1', '-P', String(port), ...args], {
    env, encoding: 'utf8', timeout: 30000, maxBuffer: 1024 * 1024, ...options,
  });
  if (result.error || result.status !== 0) throw Error('The private beta device operation failed.');
  return result.stdout ?? '';
}

function validPort(port) {
  return Number.isInteger(port) && port >= 1024 && port <= 65535;
}

/** Publish a private session file without ever replacing an existing one. */
export function betaConfigPublishCommand(temporary) {
  if (!/^\.sonder-beta-live-[a-f0-9]{16}$/.test(temporary ?? '')) throw Error('Invalid private beta temporary file.');
  // Android application sandboxes can forbid hard links. A relative symlink is
  // created atomically and -T refuses every existing destination, including a directory.
  return `'umask 077; set -C; cat > files/${temporary} && ln -s -T ${temporary} files/sonder-beta-live.json'`;
}

function validTemporary(temporary) {
  if (!/^\.sonder-beta-live-[a-f0-9]{16}$/.test(temporary ?? '')) throw Error('Invalid private beta temporary file.');
  return temporary;
}

/** Preserve the difference between an absent publication and an empty or unsafe one. */
export function betaInspectConfigCommand(temporary) {
  const expected = temporary === null ? '' : validTemporary(temporary);
  const staged = `files/${expected}`;
  const lines = [
    ': SONDER_CONFIG_STATE',
    'if ! test -d files || ! test -r files || ! test -x files; then printf "UNREADABLE\\n"; exit 0; fi',
    'entries=$(ls -1A files) || { printf "UNREADABLE\\n"; exit 0; }',
    'if test -L files/sonder-beta-live.json; then',
    '  linkTarget=$(readlink files/sonder-beta-live.json) || { printf "UNREADABLE\\n"; exit 0; }',
    `  if test "$linkTarget" != "${expected}" || test -L ${staged}; then printf "FOREIGN\\n"`,
    `  elif test ! -e ${staged}; then`,
    `    if printf "%s\\n" "$entries" | grep -Fx "${expected}" >/dev/null; then printf "UNREADABLE\\n"; else printf "DANGLING\\n"; fi`,
    `  elif ! test -f ${staged}; then printf "FOREIGN\\n"`,
    `  elif ! test -r ${staged}; then printf "UNREADABLE\\n"`,
    `  elif ! test -s ${staged}; then printf "EMPTY\\n"`,
    `  else printf "PRESENT\\n"; cat ${staged} || exit 1; fi`,
    'elif test -e files/sonder-beta-live.json; then printf "FOREIGN\\n"',
    'elif printf "%s\\n" "$entries" | grep -Fx "sonder-beta-live.json" >/dev/null; then printf "UNREADABLE\\n"',
    'else printf "ABSENT\\n"; fi',
  ];
  return `'${lines.join('\n')}'`;
}

export function betaInspectTemporaryCommand(temporary) {
  const staged = `files/${validTemporary(temporary)}`;
  const lines = [
    ': SONDER_TEMP_STATE',
    'if ! test -d files || ! test -r files || ! test -x files; then printf "UNREADABLE\\n"; exit 0; fi',
    'entries=$(ls -1A files) || { printf "UNREADABLE\\n"; exit 0; }',
    `if test -L ${staged}; then printf "FOREIGN\\n"`,
    `elif test -f ${staged}; then`,
    `  if ! test -r ${staged}; then printf "UNREADABLE\\n"`,
    `  elif ! test -s ${staged}; then printf "EMPTY\\n"`,
    `  else printf "PRESENT\\n"; cat ${staged} || exit 1; fi`,
    `elif test -e ${staged}; then printf "FOREIGN\\n"`,
    `elif printf "%s\\n" "$entries" | grep -Fx "${temporary}" >/dev/null; then printf "UNREADABLE\\n"`,
    'else printf "ABSENT\\n"; fi',
  ];
  return `'${lines.join('\n')}'`;
}

/** Compare the private staged bytes again immediately before removing either owned path. */
export function betaRemovePublicationCommand(temporary) {
  const name = validTemporary(temporary);
  return `': SONDER_REMOVE_CONFIG; test -L files/sonder-beta-live.json && test "$(readlink files/sonder-beta-live.json)" = "${name}" && test ! -L files/${name} && test -f files/${name} && cmp -s files/${name} - && rm -- files/sonder-beta-live.json && rm -- files/${name}'`;
}

export function betaRemoveTemporaryCommand(temporary) {
  const name = validTemporary(temporary);
  return `': SONDER_REMOVE_TEMP; test ! -L files/${name} && test -f files/${name} && cmp -s files/${name} - && rm -- files/${name}'`;
}

function parseInspection(output) {
  const newline = output.indexOf('\n');
  if (newline < 0) throw Error('The private beta session state is unavailable.');
  const state = output.slice(0, newline), content = output.slice(newline + 1);
  if (!['ABSENT', 'DANGLING', 'EMPTY', 'FOREIGN', 'UNREADABLE', 'PRESENT'].includes(state) ||
      state !== 'PRESENT' && content !== '') throw Error('The private beta session state is unavailable.');
  return { state, content };
}

function classifyOwnership(inspection, expected) {
  if (inspection.state === 'PRESENT' && (typeof expected !== 'string' || inspection.content !== expected)) {
    return { state: 'MISMATCH', content: '' };
  }
  return inspection;
}

export function verifyPrivateListeners(relayPort, apiPort) {
  for (const port of [relayPort, apiPort]) {
    const result = spawnSync('ss', ['-H', '-ltnp', 'sport', '=', `:${port}`], { encoding: 'utf8', timeout: 10000 });
    if (result.error || result.status !== 0) throw Error('A private beta listener could not be verified.');
    const rows = result.stdout.trim().split('\n').filter(Boolean);
    if (!rows.length) throw Error('A private beta listener is unavailable.');
    for (const row of rows) {
      const local = row.trim().split(/\s+/)[3] ?? '';
      const pids = [...row.matchAll(/pid=(\d+)/g)].map(match => Number(match[1]));
      if ((!local.startsWith('127.0.0.1:') && !local.startsWith('[::1]:')) || !pids.length || pids.some(pid => pid !== process.pid)) {
        throw Error('A beta listener is not private to this session.');
      }
    }
  }
}

/** Caller must verify the installed beta package and signer before this session. */
export async function startLiveTransport({ selectionFile, adbPort, relayPort, apiPort, capability, profileId, configureAuthorities, verifyInstalled, recovery, isStopped = () => false }, dependencies = {}) {
  if (!selectionFile || !validPort(adbPort) || !validPort(relayPort) || !validPort(apiPort) || relayPort === apiPort ||
      typeof capability !== 'string' || !CAPABILITY.test(capability) || !/^[a-f0-9]{32}$/.test(profileId ?? '') ||
      typeof configureAuthorities !== 'function' || typeof verifyInstalled !== 'function' || typeof isStopped !== 'function' ||
      !recovery || typeof recovery.acquire !== 'function' || typeof recovery.assert !== 'function' ||
      typeof recovery.abandoned !== 'function' || typeof recovery.create !== 'function') {
    throw Error('Invalid private beta session.');
  }
  const select = dependencies.select ?? (() => readSelectedDevice(selectionFile, adbPort));
  const call = dependencies.adb ?? ((args, options) => adb(adbPort, args, options));
  const selected = select();
  const deviceLock = await recovery.acquire(selected);
  try {
    await (dependencies.verifyListeners ?? verifyPrivateListeners)(relayPort, apiPort);
    await verifyInstalled(selected);
  } catch { deviceLock.release(); throw Error('The private beta session verification failed.'); }
  const sameDevice = () => {
    recovery.assert(deviceLock, selected);
    const current = select();
    if (current.transport !== selected.transport || current.identity !== selected.identity || current.model !== selected.model) {
      throw Error('The selected beta device changed.');
    }
  };
  const target = args => ['-s', selected.transport, ...args];
  const mappings = [];
  let config = null;
  let configAttempted = false;
  let temporary = null;
  let reverseUncertain = false;
  let launchUncertain = false;
  let profileAttempted = false;
  let closed = false;
  const pause = dependencies.pause ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const liveProcessRunning = () => {
    const state = call(target(['shell', 'run-as', PACKAGE, 'sh', '-c',
      "'pidof no.pecori.sonder.beta:sonder_live >/dev/null 2>&1; case $? in 0) echo active;; 1) echo inactive;; *) exit 1;; esac'"])).trim();
    if (state !== 'active' && state !== 'inactive') throw Error('The live process state is unavailable.');
    return state === 'active';
  };
  const inspectConfig = expectedTemporary => parseInspection(call(target(['shell', '-T', 'run-as', PACKAGE, 'sh', '-c',
    betaInspectConfigCommand(expectedTemporary)])));
  const inspectTemporary = name => parseInspection(call(target(['shell', '-T', 'run-as', PACKAGE, 'sh', '-c',
    betaInspectTemporaryCommand(name)])));
  const mappingRows = () => call(target(['reverse', '--list'])).split(/\r?\n/).map(row => row.trim().split(/\s+/));
  const waitForLiveExit = async () => {
    for (let attempt = 0; attempt < 120; attempt++) {
      sameDevice();
      if (!liveProcessRunning()) return;
      await pause(500);
    }
    throw Error('The live process has not exited.');
  };
  const profileCommand = (id, remove) => {
    const marker = `files/sonder-beta-live-profile-${id}`;
    const readyMarker = `files/sonder-beta-live-ready-${id}`;
    const directory = `app_webview_sonder_live_${id}`;
    const files = `files/sonder-beta-live-data-${id}`;
    const verify = `if test -e ${marker}; then test ! -L ${marker} && test "$(cat ${marker})" = ${id} && test ! -L ${directory} && test ! -L ${files} || exit 1; else test ! -e ${directory} && test ! -L ${directory} && test ! -e ${files} && test ! -L ${files} || exit 1; fi; if test -e ${readyMarker}; then test ! -L ${readyMarker} && grep -Eq "^${id}:[0-9]+$" ${readyMarker} || exit 1; else test ! -L ${readyMarker} || exit 1; fi`;
    const cleanup = `if test -e ${marker}; then if test -e ${directory}; then test -d ${directory} && rm -rf -- ${directory} || exit 1; fi; if test -e ${files}; then test -d ${files} && rm -rf -- ${files} || exit 1; fi; rm -- ${marker} || exit 1; fi; if test -e ${readyMarker}; then rm -- ${readyMarker} || exit 1; fi`;
    return `'${verify}${remove ? `; ${cleanup}` : ''}'`;
  };
  const writeOwner = (owner, state) => {
    if (owner.restore) owner.restore(state);
    owner.write();
  };
  const dropCompletedConfig = owner => {
    const state = owner.snapshot ? owner.snapshot() : owner.state;
    if (!state.configAttempted && !state.temporary && state.config !== null) {
      state.config = null;
      writeOwner(owner, state);
    }
  };
  const resolveOwner = owner => {
    if (dependencies.adb) return;
    const state = owner.snapshot ? owner.snapshot() : owner.state;
    const pending = inspectLiveOperation(owner.directory);
    if (!pending) {
      if (state.operationProtocol === 1 && (state.reverseUncertain || state.launchUncertain)) {
        state.reverseUncertain = false; state.launchUncertain = false; writeOwner(owner, state);
      }
      return;
    }
    const { operation, started, receipt } = pending;
    if (started && (!receipt || receipt.status !== 0)) throw Error('The private beta session requires cleanup.');
    if (receipt && receipt.status !== 0) throw Error('The private beta session requires cleanup.');
    if (operation.kind === 'reverse-create') {
      if (receipt) {
        const value = Buffer.from(receipt.stdout, 'base64').toString('utf8').trim();
        const device = Number(value);
        if (!/^\d+$/.test(value) || !validPort(device) || !validPort(operation.host)) throw Error('The private beta session requires cleanup.');
        if (!state.mappings.some(mapping => mapping.device === device && mapping.host === operation.host)) {
          if (state.mappings.length) throw Error('The private beta session requires cleanup.');
          state.mappings.push({ device, host: operation.host });
        }
      }
      state.reverseUncertain = false;
    }
    if (operation.kind === 'launch') state.launchUncertain = false;
    writeOwner(owner, state);
    finishLiveOperation(owner.directory, operation);
  };
  const mutate = (owner, kind, args, { input = false, host = null } = {}, confirmed = () => {}) => {
    if (dependencies.adb) {
      const state = owner.snapshot ? owner.snapshot() : owner.state;
      const output = call(args, input ? { input: state.config } : undefined);
      confirmed(output); owner.write(); return output;
    }
    const operation = prepareLiveOperation(owner.directory, { kind, port: adbPort, args, input: input ? 'config' : null, host });
    const output = executeLiveOperation(deviceLock, selected.identity, owner.directory, operation);
    confirmed(output);
    owner.write();
    finishLiveOperation(owner.directory, operation);
    return output;
  };
  const updateOwner = (owner, changes, write = false) => {
    const state = owner.snapshot ? owner.snapshot() : owner.state;
    Object.assign(state, changes);
    if (owner.restore) owner.restore(state);
    if (write) owner.write();
  };
  const cleanupPublication = owner => {
    const state = owner.snapshot ? owner.snapshot() : owner.state;
    if (!state.configAttempted && !state.temporary) return;
    const current = classifyOwnership(inspectConfig(state.temporary), state.config);
    if (current.state === 'PRESENT') {
      if (!state.configAttempted || !state.temporary) {
        throw Error('The private beta session requires cleanup.');
      }
      mutate(owner, 'remove-config', target(['shell', '-T', 'run-as', PACKAGE, 'sh', '-c', betaRemovePublicationCommand(state.temporary)]),
        { input: true }, () => updateOwner(owner, { configAttempted: false, temporary: null }));
      return;
    }
    if (current.state !== 'ABSENT') throw Error('The private beta session requires cleanup.');
    if (state.temporary) {
      const staged = classifyOwnership(inspectTemporary(state.temporary), state.config);
      if (staged.state === 'PRESENT') {
        mutate(owner, 'remove-temp', target(['shell', '-T', 'run-as', PACKAGE, 'sh', '-c', betaRemoveTemporaryCommand(state.temporary)]),
          { input: true }, () => updateOwner(owner, { temporary: null }));
      } else if (staged.state === 'ABSENT') updateOwner(owner, { temporary: null }, true);
      else throw Error('The private beta session requires cleanup.');
    }
    if (state.configAttempted) updateOwner(owner, { configAttempted: false }, true);
  };

  // Recover only records whose previous host process is gone, whose selected
  // device still matches, and whose exact config and reverse mapping still
  // belong to that record. Ambiguous operations remain untouched.
  try {
    for (const orphan of await recovery.abandoned(selected, deviceLock)) {
      const old = orphan.state;
      resolveOwner(orphan);
      if (old.reverseUncertain || old.launchUncertain) throw Error('The private beta session requires cleanup.');
      sameDevice();
      const current = classifyOwnership(inspectConfig(old.temporary), old.config);
      if (current.state !== 'ABSENT' && (current.state !== 'PRESENT' || !old.configAttempted)) {
        throw Error('The private beta session requires cleanup.');
      }
      if (old.profileAttempted) call(target(['shell', 'run-as', PACKAGE, 'sh', '-c', profileCommand(old.profileId, false)]));
      const rows = mappingRows();
      for (const mapping of old.mappings) {
        if (rows.some(row => row.length === 3 && (row[0] === selected.transport || row[0] === 'host-serial') &&
            row[1] === `tcp:${mapping.device}` && row[2] !== `tcp:${mapping.host}`)) {
          throw Error('The private beta session requires cleanup.');
        }
      }
      // A live process with no matching config might belong to a different
      // session that is stopping. Wait, without modifying it or its mapping.
      if (current.state === 'ABSENT' && liveProcessRunning()) await waitForLiveExit();
      sameDevice(); cleanupPublication(orphan);
      dropCompletedConfig(orphan);
      for (const mapping of [...old.mappings]) {
        sameDevice();
        const latest = mappingRows();
        if (latest.some(row => row.length === 3 && (row[0] === selected.transport || row[0] === 'host-serial') &&
            row[1] === `tcp:${mapping.device}` && row[2] === `tcp:${mapping.host}`)) {
          mutate(orphan, 'remove-reverse', target(['reverse', '--remove', `tcp:${mapping.device}`]), {},
            () => { old.mappings.splice(old.mappings.indexOf(mapping), 1); });
        } else if (latest.some(row => row.length === 3 && row[1] === `tcp:${mapping.device}`)) {
          throw Error('The private beta session requires cleanup.');
        }
      }
      if (old.profileAttempted) {
        await waitForLiveExit();
        sameDevice(); mutate(orphan, 'profile-cleanup', target(['shell', 'run-as', PACKAGE, 'sh', '-c', profileCommand(old.profileId, true)]), {},
          () => { old.profileAttempted = false; });
      }
      orphan.finish();
    }
  } catch (error) {
    deviceLock.release();
    throw error;
  }
  let ledger;
  try { ledger = recovery.create(selected, deviceLock); }
  catch (error) { deviceLock.release(); throw error; }
  const snapshot = () => ({ config, configAttempted, temporary, reverseUncertain, launchUncertain, profileAttempted,
    operationProtocol: 1, mappings: mappings.map(mapping => ({ ...mapping })) });
  const saveOwnership = () => ledger.write(snapshot());
  const own = { directory: ledger.directory, snapshot, write: saveOwnership, restore(state) {
    config = state.config; configAttempted = state.configAttempted; temporary = state.temporary;
    reverseUncertain = state.reverseUncertain; launchUncertain = state.launchUncertain; profileAttempted = state.profileAttempted;
    mappings.splice(0, mappings.length, ...state.mappings);
  } };
  async function close() {
    if (closed) return;
    resolveOwner(own);
    let failed = reverseUncertain || launchUncertain;
    try {
      sameDevice();
      if (configAttempted || temporary) {
        try {
          cleanupPublication(own);
        } catch { failed = true; }
      }
      if (failed) throw Error('The private beta session could not be fully cleaned up.');
      dropCompletedConfig(own);
      for (const mapping of [...mappings].reverse()) {
        try {
          sameDevice();
          const rows = mappingRows();
          if (rows.some(row => row.length === 3 && (row[0] === selected.transport || row[0] === 'host-serial') && row[1] === `tcp:${mapping.device}` && row[2] === `tcp:${mapping.host}`)) {
            mutate(own, 'remove-reverse', target(['reverse', '--remove', `tcp:${mapping.device}`]), {},
              () => { mappings.splice(mappings.indexOf(mapping), 1); });
          } else failed = true;
        } catch { failed = true; }
      }
      if (profileAttempted && !launchUncertain) {
        try {
          await waitForLiveExit();
          sameDevice();
          mutate(own, 'profile-cleanup', target(['shell', 'run-as', PACKAGE, 'sh', '-c', profileCommand(profileId, true)]), {},
            () => { profileAttempted = false; });
        } catch { failed = true; }
      }
    } catch { failed = true; }
    if (failed) throw Error('The private beta session could not be fully cleaned up.');
    ledger.finish();
    deviceLock.release();
    closed = true;
  }
  try {
    saveOwnership();
    sameDevice();
    const readyMarker = `files/sonder-beta-live-ready-${profileId}`;
    call(target(['shell', 'run-as', PACKAGE, 'sh', '-c', `'test ! -e files/sonder-beta-live.json && test ! -e ${readyMarker} && test ! -L ${readyMarker}'`]));
    sameDevice();
    if (liveProcessRunning()) throw Error('A private beta live process is already active.');
    for (const host of [relayPort]) {
      sameDevice();
      reverseUncertain = true;
      saveOwnership();
      mutate(own, 'reverse-create', target(['reverse', '--no-rebind', 'tcp:0', `tcp:${host}`]), { host }, output => {
        const value = output.trim(), device = Number(value);
        if (!/^\d+$/.test(value) || !validPort(device) || mappings.some(mapping => mapping.device === device)) {
          throw Error('The private beta tunnel could not be created.');
        }
        mappings.push({ host, device }); reverseUncertain = false;
      });
    }
    await configureAuthorities({ relayDevicePort: mappings[0].device, apiDevicePort: mappings[0].device });
    config = JSON.stringify({ version: 1, relayPort: mappings[0].device, apiPort: mappings[0].device, capability, profileId }) + '\n';
    temporary = `.sonder-beta-live-${randomBytes(8).toString('hex')}`;
    const write = betaConfigPublishCommand(temporary);
    sameDevice();
    configAttempted = true;
    saveOwnership();
    mutate(own, 'config-publish', target(['shell', '-T', 'run-as', PACKAGE, 'sh', '-c', write]), { input: true });
    sameDevice();
    profileAttempted = true;
    launchUncertain = true;
    saveOwnership();
    const started = mutate(own, 'launch', target(['shell', 'am', 'start', '-W', '-n', `${PACKAGE}/no.pecori.sonder.BetaLiveLauncherActivity`]), {},
      () => { launchUncertain = false; });
    if (/(?:^|\n)Error:/i.test(started)) throw Error('The private beta activity could not start.');
    const ready = dependencies.ready ?? (() => {
      const value = call(target(['shell', 'run-as', PACKAGE, 'sh', '-c',
        `'if test -f ${readyMarker} && test ! -L ${readyMarker}; then cat ${readyMarker}; fi'`])).trim();
      return new RegExp(`^${profileId}:[0-9]+$`).test(value);
    });
    let confirmed = false;
    for (let attempt = 0; attempt < 180; attempt++) {
      if (isStopped()) throw Error('The private beta session was stopped.');
      sameDevice();
      if (await ready()) { confirmed = true; break; }
      await pause(500);
    }
    if (!confirmed) throw Error('The private beta session did not become ready.');
    return { apiOrigin: 'https://localhost', close };
  } catch (error) {
    try { await close(); } catch { throw Error('The private beta session failed and requires cleanup.'); }
    throw error;
  }
}

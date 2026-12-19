// Capture only the explicitly selected beta package for private signer checks.
import { captureInstalled, readSelectedDevice } from './android-beta-device.mjs';

try {
  const [selection, output] = process.argv.slice(2);
  const port = Number(process.env.SONDER_BETA_ADB_PORT || 5037);
  if (process.argv.length !== 4 || !selection || !output) throw Error();
  const before = readSelectedDevice(selection, port);
  captureInstalled(before, port, output);
  const after = readSelectedDevice(selection, port);
  if (after.transport !== before.transport || after.identity !== before.identity || after.model !== before.model) throw Error();
} catch {
  console.error('Could not capture the selected beta package privately.');
  process.exitCode = 1;
}

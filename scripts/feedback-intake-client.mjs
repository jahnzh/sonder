// Host-only, inactive transport for Sonder's private feedback intake.
// This module never launches workers, invokes Orca, or prints private data.
import { randomBytes, createHash } from "node:crypto";
import { request } from "node:http";
import { closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, openSync,
  readdirSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

const HANDLE = /^[a-f0-9]{32}$/;
const CLAIM = /^[a-f0-9]{64}$/;
const DISPATCH = /^ctx_[a-zA-Z0-9_-]+$/;
const RUN = /^run_[a-zA-Z0-9_-]+$/;
const TASK = /^task_[a-zA-Z0-9_-]+$/;
const RELAY = /^[a-zA-Z0-9:_-]{1,160}$/;
const MAX_RECEIPTS = 128;
const RECEIPT_BYTES = 8192;
const RETENTION_MS = 90 * 86_400_000;
const JSON_BYTES = 1024 * 1024;
const MEDIA_BYTES = 12 * 1024 * 1024;

function privateDirectory(path) {
  if (!isAbsolute(path) || resolve(path) !== path) throw new Error("A private absolute directory is required.");
  const st = lstatSync(path);
  if (!st.isDirectory() || st.isSymbolicLink() || (st.mode & 0o777) !== 0o700 ||
      st.uid !== process.getuid?.() || realpathSync(path) !== path) throw new Error("The private directory is unsafe.");
  return st;
}

function privateFile(path, maxBytes) {
  const before = lstatSync(path);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || (before.mode & 0o077) !== 0 ||
      before.uid !== process.getuid?.() || before.size > maxBytes) throw new Error("The private file is unsafe.");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const after = fstatSync(fd);
    if (!after.isFile() || after.dev !== before.dev || after.ino !== before.ino || after.nlink !== 1 ||
        (after.mode & 0o077) !== 0 || after.uid !== before.uid || after.size > maxBytes) throw new Error("The private file changed.");
    const bytes = Buffer.alloc(maxBytes + 1);
    let used = 0;
    while (used < bytes.length) {
      const count = readSync(fd, bytes, used, bytes.length - used, null);
      if (!count) break;
      used += count;
    }
    if (used > maxBytes) throw new Error("The private file is too large.");
    return bytes.subarray(0, used);
  } finally { closeSync(fd); }
}

function syncDirectory(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function identity(value) {
  if (!value || !Number.isSafeInteger(value.id) || value.id < 1 || !Number.isSafeInteger(value.createdAt) || value.createdAt < 1 ||
      typeof value.claim !== "string" || !CLAIM.test(value.claim)) throw new Error("Invalid feedback claim.");
  return { id: value.id, createdAt: value.createdAt, claim: value.claim };
}

function assignment(value) {
  if (!value || typeof value.relayRunId !== "string" || !RELAY.test(value.relayRunId) ||
      typeof value.runId !== "string" || !RUN.test(value.runId) || typeof value.taskId !== "string" || !TASK.test(value.taskId) ||
      value.relayRunId === value.runId) throw new Error("The exact relay, run and task are required.");
  return { relayRunId: value.relayRunId, runId: value.runId, taskId: value.taskId };
}

/** The caller must be a trusted host process; paths and the token must never be forwarded to a worker or browser. */
export class FeedbackIntakeClient {
  constructor({ socketPath, tokenPath, receiptDir, verifyEvidence, now = Date.now }) {
    if (![socketPath, tokenPath, receiptDir].every((p) => typeof p === "string" && isAbsolute(p) && resolve(p) === p))
      throw new Error("Absolute private paths are required.");
    this.socketPath = socketPath;
    this.tokenPath = tokenPath;
    this.receiptDir = receiptDir;
    this.receiptIdentity = null;
    this.verifyEvidence = verifyEvidence;
    this.now = now;
  }

  #receiptPath(handle) {
    if (typeof handle !== "string" || !HANDLE.test(handle)) throw new Error("Invalid local receipt.");
    return join(this.receiptDir, `${handle}.json`);
  }

  #read(handle) {
    let row;
    try { row = JSON.parse(privateFile(this.#receiptPath(handle), RECEIPT_BYTES).toString("utf8")); }
    catch { throw new Error("The private receipt is invalid."); }
    if (!row || row.version !== 1 || row.handle !== handle || typeof row.phase !== "string" ||
        !Number.isSafeInteger(row.updatedAt)) throw new Error("The private receipt is invalid.");
    if (row.claim) identity(row.claim);
    if (row.assignment) assignment(row.assignment);
    if (row.dispatch && !DISPATCH.test(row.dispatch)) throw new Error("The private receipt is invalid.");
    return row;
  }

  #write(handle, row, create = false) {
    const target = this.#receiptPath(handle);
    const bytes = Buffer.from(JSON.stringify({ ...row, version: 1, handle, updatedAt: this.now() }));
    if (bytes.length > RECEIPT_BYTES) throw new Error("The private receipt is too large.");
    if (!create) this.#read(handle);
    const temporary = join(this.receiptDir, `.tmp-${randomBytes(16).toString("hex")}`);
    let created = false;
    try {
      const fd = openSync(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      created = true;
      try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
      if (create && existsSync(target)) throw new Error("The local receipt already exists.");
      renameSync(temporary, target);
      syncDirectory(this.receiptDir);
    } finally { if (created && existsSync(temporary)) unlinkSync(temporary); }
  }

  async #locked(work) {
    const folder = privateDirectory(this.receiptDir);
    if (this.receiptIdentity && (this.receiptIdentity.dev !== folder.dev || this.receiptIdentity.ino !== folder.ino))
      throw new Error("The private receipt directory changed identity.");
    this.receiptIdentity ??= { dev: folder.dev, ino: folder.ino };
    const path = join(this.receiptDir, ".client.lock");
    let fd;
    try { fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600); }
    catch { throw new Error("The private intake client is busy or requires recovery."); }
    const original = fstatSync(fd);
    try {
      writeFileSync(fd, `${process.pid}\n`);
      fsyncSync(fd);
      return await work();
    } finally {
      closeSync(fd);
      try {
        const after = lstatSync(path);
        if (after.isFile() && after.dev === original.dev && after.ino === original.ino && after.nlink === 1) unlinkSync(path);
      } catch { /* A replaced or missing lock requires operator inspection. */ }
    }
  }

  #connection() {
    const folder = this.socketPath.slice(0, this.socketPath.lastIndexOf("/")) || "/";
    privateDirectory(folder);
    const socket = lstatSync(this.socketPath);
    if (!socket.isSocket() || socket.isSymbolicLink() || socket.nlink !== 1 || (socket.mode & 0o777) !== 0o600 ||
        socket.uid !== process.getuid?.()) throw new Error("The feedback intake socket is unsafe.");
    const token = privateFile(this.tokenPath, 4096).toString("utf8").trim();
    if (Buffer.byteLength(token) < 32 || /\s/.test(token)) throw new Error("The intake credential is unavailable.");
    return token;
  }

  async #request(operation, payload, limit = JSON_BYTES) {
    const token = this.#connection();
    const body = Buffer.from(JSON.stringify(payload));
    if (body.length > 4096) throw new Error("The intake request is too large.");
    return await new Promise((resolvePromise, reject) => {
      const req = request({ socketPath: this.socketPath, path: `/internal/feedback/${operation}`, method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "content-length": body.length }, timeout: 5000 }, (res) => {
        const chunks = [];
        let size = 0;
        res.on("data", (chunk) => {
          size += chunk.length;
          if (size > limit) { req.destroy(); reject(new Error("The intake response is too large.")); return; }
          chunks.push(chunk);
        });
        res.on("end", () => {
          if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) return reject(new Error("The intake request was rejected."));
          resolvePromise(Buffer.concat(chunks, size));
        });
        res.on("error", () => reject(new Error("The intake response was interrupted.")));
      });
      req.on("timeout", () => req.destroy());
      req.on("error", () => reject(new Error("The intake request was not confirmed.")));
      req.end(body);
    });
  }

  async #json(operation, payload) {
    try { return JSON.parse((await this.#request(operation, payload)).toString("utf8")); }
    catch { throw new Error("The intake request was not confirmed."); }
  }

  /** A lost claim response remains fenced locally until a trusted recovery establishes no launch. */
  async claim() {
    return await this.#locked(async () => {
      const names = readdirSync(this.receiptDir).filter((name) => /^[a-f0-9]{32}\.json$/.test(name));
      if (names.length >= MAX_RECEIPTS) throw new Error("The private receipt limit has been reached.");
      this.#connection();
      const handle = randomBytes(16).toString("hex");
      this.#write(handle, { phase: "claiming" }, true);
      const result = await this.#json("claim", {});
      if (result?.claim === null) { unlinkSync(this.#receiptPath(handle)); syncDirectory(this.receiptDir); return null; }
      const claim = identity(result?.claim);
      this.#write(handle, { phase: "claimed", claim });
      return { handle };
    });
  }

  async list() {
    return await this.#locked(async () => readdirSync(this.receiptDir).filter((name) => /^[a-f0-9]{32}\.json$/.test(name)).map((name) => {
      const handle = name.slice(0, -5);
      return { handle, phase: this.#read(handle).phase };
    }));
  }

  async read(handle) {
    return await this.#locked(async () => {
      const row = this.#read(handle);
      if (!["claimed", "preparing", "prepared", "binding", "bound"].includes(row.phase)) throw new Error("The claim is not readable.");
      return await this.#json("read", identity(row.claim));
    });
  }

  /** Media stays in memory; any persistence by the host must use its verified private HDD. */
  async media(handle, kind) {
    if (!["audio", "screenshot"].includes(kind)) throw new Error("Invalid attachment kind.");
    return await this.#locked(async () => {
      const row = this.#read(handle);
      if (!["claimed", "preparing", "prepared", "binding", "bound"].includes(row.phase)) throw new Error("The claim is not readable.");
      return await this.#request("media", { ...identity(row.claim), kind }, kind === "audio" ? MEDIA_BYTES : 4 * 1024 * 1024);
    });
  }

  async prepare(handle, context) {
    return await this.#locked(async () => {
      const row = this.#read(handle);
      if (!["claimed", "preparing", "prepared"].includes(row.phase)) throw new Error("The claim cannot be prepared.");
      const next = assignment(context);
      if (row.assignment && JSON.stringify(assignment(row.assignment)) !== JSON.stringify(next)) throw new Error("The assignment changed.");
      if (row.phase === "prepared") return;
      this.#write(handle, { ...row, phase: "preparing", assignment: next });
      await this.#json("prepare", identity(row.claim));
      this.#write(handle, { ...row, phase: "prepared", assignment: next });
    });
  }

  /** The host admission helper must already have bound this exact dispatch. */
  async bind(handle, admission) {
    return await this.#locked(async () => {
      const row = this.#read(handle);
      const dispatch = admission?.dispatch;
      if (typeof dispatch !== "string" || !DISPATCH.test(dispatch) || !row.assignment || !["reuse", "settled"].includes(admission?.status) ||
          !["prepared", "binding", "bound"].includes(row.phase) || (row.dispatch && row.dispatch !== dispatch))
        throw new Error("The dispatch is not a confirmed admission.");
      if (row.phase === "bound") return;
      this.#write(handle, { ...row, phase: "binding", dispatch });
      await this.#json("bind", { ...identity(row.claim), dispatch });
      this.#write(handle, { ...row, phase: "bound", dispatch });
    });
  }

  async complete(handle) {
    return await this.#locked(async () => {
      const row = this.#read(handle);
      if (!["bound", "completing", "completed"].includes(row.phase) || !row.dispatch) throw new Error("The claim is not bound.");
      if (row.phase === "completed") return;
      this.#write(handle, { ...row, phase: "completing" });
      await this.#json("complete", { ...identity(row.claim), dispatch: row.dispatch });
      this.#write(handle, { ...row, phase: "completed" });
    });
  }

  async release(handle) {
    return await this.#locked(async () => {
      const row = this.#read(handle);
      if (row.phase !== "claimed") throw new Error("Only an unprepared claim can be released.");
      this.#write(handle, { ...row, phase: "releasing" });
      await this.#json("release", identity(row.claim));
      this.#write(handle, { ...row, phase: "released" });
    });
  }

  /** The server itself recovers an untouched claim after 30 minutes; never invent its lost capability. */
  async abandonUnidentified(handle, evidence) {
    return await this.#locked(async () => {
      const row = this.#read(handle);
      if (row.phase !== "claiming" || this.now() - row.updatedAt < 31 * 60_000 || typeof this.verifyEvidence !== "function")
        throw new Error("The unidentified claim is still held.");
      const bytes = Buffer.from(JSON.stringify(evidence));
      if (!bytes.length || bytes.length > 16 * 1024) throw new Error("The recovery evidence is invalid.");
      let proof;
      try { proof = await this.verifyEvidence({ handle, id: null, createdAt: null, dispatch: null, outcome: "unidentified", evidence }); }
      catch { throw new Error("The recovery evidence could not be verified."); }
      if (proof?.verified !== true || proof.handle !== handle || proof.outcome !== "unidentified" || proof.requestSettled !== true ||
          proof.neverLaunched !== true || proof.noMutationInFlight !== true)
        throw new Error("The unidentified claim is still held.");
      this.#write(handle, { ...row, phase: "recovered", outcome: "unidentified", evidenceDigest: createHash("sha256").update(bytes).digest("hex") });
    });
  }

  /** Recovery is unavailable until a trusted host adapter independently verifies exact launch and revocation evidence. */
  async recover(handle, outcome, evidence) {
    return await this.#locked(async () => {
      const row = this.#read(handle);
      if (typeof this.verifyEvidence !== "function" || !["never-launched", "settled-without-intake"].includes(outcome))
        throw new Error("Verified recovery evidence is required.");
      if (outcome === "never-launched" && !["preparing", "prepared", "reconciling"].includes(row.phase)) throw new Error("The claim cannot be recovered.");
      if (outcome === "settled-without-intake" && (!["bound", "completing", "reconciling"].includes(row.phase) || !row.dispatch))
        throw new Error("The claim cannot be recovered.");
      const bytes = Buffer.from(JSON.stringify(evidence));
      if (!bytes.length || bytes.length > 16 * 1024) throw new Error("The recovery evidence is invalid.");
      const digest = createHash("sha256").update(bytes).digest("hex");
      if (row.evidenceDigest && (row.evidenceDigest !== digest || row.outcome !== outcome)) throw new Error("The prior recovery must be reconciled first.");
      const context = assignment(row.assignment);
      let proof;
      try { proof = await this.verifyEvidence({ id: row.claim?.id, createdAt: row.claim?.createdAt, ...context, dispatch: row.dispatch || null, outcome, evidence }); }
      catch { throw new Error("The recovery evidence could not be verified."); }
      if (proof?.verified !== true || proof.requestSettled !== true || proof.id !== row.claim?.id || proof.createdAt !== row.claim?.createdAt ||
          proof.relayRunId !== context.relayRunId || proof.runId !== context.runId || proof.taskId !== context.taskId || proof.outcome !== outcome ||
          (proof.dispatch || null) !== (row.dispatch || null) ||
          (outcome === "never-launched" && proof.neverLaunched !== true) ||
          (outcome === "settled-without-intake" && (proof.dispatch !== row.dispatch || proof.exactWorkerExited !== true || proof.capabilityRevoked !== true)))
        throw new Error("The recovery evidence is not sufficient.");
      if (row.phase === "reconciling") {
        const result = await this.#json("receipt", { id: row.claim.id, createdAt: row.claim.createdAt, evidenceDigest: digest });
        if (result?.receipt?.action === outcome && (result.receipt.dispatch || null) === (row.dispatch || null)) {
          this.#write(handle, { ...row, phase: "recovered" });
          return;
        }
        if (proof.noMutationInFlight !== true) throw new Error("The prior recovery outcome is uncertain.");
      }
      if (row.phase === "preparing") await this.#json("prepare", identity(row.claim));
      this.#write(handle, { ...row, phase: "reconciling", outcome, evidenceDigest: digest });
      await this.#json("reconcile", { ...identity(row.claim), outcome, ...(row.dispatch ? { dispatch: row.dispatch } : {}), evidenceDigest: digest });
      this.#write(handle, { ...row, phase: "recovered", outcome, evidenceDigest: digest });
    });
  }

  /** Never prune unresolved receipts; stop at the cap rather than evicting ambiguous work. */
  async prune() {
    return await this.#locked(async () => {
      let removed = 0;
      for (const name of readdirSync(this.receiptDir)) {
        if (!/^[a-f0-9]{32}\.json$/.test(name)) continue;
        const handle = name.slice(0, -5);
        const row = this.#read(handle);
        if (["completed", "released", "recovered"].includes(row.phase) && this.now() - row.updatedAt >= RETENTION_MS) {
          unlinkSync(this.#receiptPath(handle));
          removed++;
        }
      }
      if (removed) syncDirectory(this.receiptDir);
      return removed;
    });
  }
}

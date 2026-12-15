import { parentPort, workerData } from "node:worker_threads";
import { buildConsensusRows, type MemberSentence } from "./ebook-set-aligner.ts";

import { CONSENSUS_MAX_CELLS } from "./ebook-set-consensus-limits.ts";

if (!parentPort) throw new Error("Consensus worker requires a parent port.");
// The setup cost of interning outweighed the saving for small pairs in the audit (#996).
const compactFromCells = process.env.SONDER_COMPACT_CONSENSUS === "1" ? 5_000_000 : Infinity;
parentPort.postMessage(buildConsensusRows(workerData as MemberSentence[][], CONSENSUS_MAX_CELLS, compactFromCells));

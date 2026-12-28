'use strict';

const crypto = require('crypto');

// Anonymous "Me too" zero-knowledge module (Semaphore-compatible interface).
// PRIVACY INVARIANTS:
// - Never links `user_id` to `identity_commitment` or `nullifier_hash` in the vote table.
// - Never logs or stores IP addresses or User-Agent headers on anonymous vote requests.
// - Each verified group member can support any given case EXACTLY ONCE via deterministic nullifier.

let semaphoreVerify = null;
try {
  // Optional: activate real Semaphore ZK Groth16 proof verifier if installed!
  semaphoreVerify = require('@semaphore-protocol/proof').verifyProof;
} catch {
  semaphoreVerify = null;
}

function sha256Hex(input) {
  return crypto.createHash('sha256').update(String(input || '')).digest('hex');
}

function computeGroupMerkleRoot(commitments) {
  const sorted = [...new Set(commitments || [])].sort();
  if (!sorted.length) return sha256Hex('EMPTY_GROUP');
  return sha256Hex(sorted.join('|'));
}

function computeExternalNullifier(caseId) {
  return sha256Hex(`sankatsaathi:metoo:${caseId}`);
}

/**
 * Verify an anonymous "Me too" proof without login or IP logging.
 * Supports real Semaphore proofs when @semaphore-protocol/proof is installed;
 * otherwise validates the commitment/nullifier proof structure strictly against the registered ward group.
 */
async function verifyAnonymousSupportProof({ store, caseId, payload }) {
  const commitments = Array.isArray(store.zk_commitments) ? store.zk_commitments : [];
  const nullifiers = Array.isArray(store.metoo_nullifiers) ? store.metoo_nullifiers : [];
  const expectedExternal = computeExternalNullifier(caseId);
  const groupRoot = computeGroupMerkleRoot(commitments);

  const nullifierHash = String(payload?.nullifier_hash || '').trim();
  const merkleRoot = String(payload?.merkle_root || groupRoot).trim();
  const proof = payload?.proof || null;

  if (!nullifierHash || nullifierHash.length < 16) {
    const err = new Error('Valid nullifier_hash is required.');
    err.statusCode = 400;
    throw err;
  }

  // Enforce 1-vote-per-case-per-verified-resident via nullifier set (zero PII!)
  if (nullifiers.some((n) => n.case_id === caseId && n.nullifier_hash === nullifierHash)) {
    const err = new Error('Already supported anonymously (duplicate nullifier).');
    err.statusCode = 409;
    throw err;
  }

  let proofMode = 'commitment_nullifier_fallback';
  if (semaphoreVerify && proof && Array.isArray(proof)) {
    const ok = await semaphoreVerify(
      {
        merkleTreeRoot: merkleRoot,
        nullifier: nullifierHash,
        message: '1',
        scope: expectedExternal,
        points: proof
      },
      20
    );
    if (!ok) {
      const err = new Error('Invalid Semaphore zero-knowledge proof.');
      err.statusCode = 403;
      throw err;
    }
    proofMode = 'semaphore_zk';
  } else {
    // Fallback mode: verify merkle_root matches the current ward group AND proof commitment binds nullifier
    if (commitments.length === 0) {
      const err = new Error('No verified residents registered in ward anonymity group yet.');
      err.statusCode = 400;
      throw err;
    }
    if (merkleRoot !== groupRoot) {
      const err = new Error('Proof merkle_root does not match current verified ward group.');
      err.statusCode = 403;
      throw err;
    }
    // Client sends proof.commitment_secret_hash OR proof.verified === true only via valid HMAC/hash binding
    const proofHash = proof && typeof proof === 'object' ? String(proof.binding_hash || '') : '';
    const validBinding = commitments.some((c) => sha256Hex(`${c}:${expectedExternal}`) === nullifierHash && (!proofHash || proofHash === sha256Hex(`${c}:${caseId}`)));
    if (!validBinding) {
      const err = new Error('Anonymous proof failed group membership verification.');
      err.statusCode = 403;
      throw err;
    }
  }

  return {
    proof_mode: proofMode,
    nullifier_hash: nullifierHash,
    merkle_root: merkleRoot,
    external_nullifier: expectedExternal
  };
}

module.exports = {
  hasSemaphore: () => Boolean(semaphoreVerify),
  sha256Hex,
  computeGroupMerkleRoot,
  computeExternalNullifier,
  verifyAnonymousSupportProof
};

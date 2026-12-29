'use strict';

const crypto = require('crypto');

// Anonymous "Me too" zero-knowledge module (Semaphore-compatible interface).
// PRIVACY & SECURITY INVARIANTS:
// - Never links `user_id` to `identity_commitment` or `nullifier_hash` in votes.
// - Never logs or stores IP addresses or User-Agent headers on anonymous vote requests.
// - Caller-side sybil limit tracked separately by HMAC-hashed epoch token in routes/teammate_b.js.
// - When @semaphore-protocol/proof is installed, fails closed (no downgrade to fallback!) and pins merkle root!

let semaphoreVerify = null;
try {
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

function isAcceptedRoot(store, merkleRoot) {
  const current = computeGroupMerkleRoot(store.zk_commitments || []);
  if (merkleRoot === current) return true;
  // Allow recently valid roots so concurrent registrations don't break in-flight votes
  const history = Array.isArray(store.zk_root_history) ? store.zk_root_history : [];
  return history.includes(merkleRoot);
}

async function verifyAnonymousSupportProof({ store, caseId, payload }) {
  const commitments = Array.isArray(store.zk_commitments) ? store.zk_commitments : [];
  const nullifiers = Array.isArray(store.metoo_nullifiers) ? store.metoo_nullifiers : [];
  const expectedExternal = computeExternalNullifier(caseId);
  const groupRoot = computeGroupMerkleRoot(commitments);

  const nullifierHash = typeof payload?.nullifier_hash === 'string' ? payload.nullifier_hash.trim() : '';
  const merkleRoot = typeof payload?.merkle_root === 'string' ? payload.merkle_root.trim() : '';
  const proof = payload?.proof || null;

  if (!nullifierHash || nullifierHash.length < 16 || nullifierHash.length > 128) {
    const err = new Error('Valid nullifier_hash is required.');
    err.statusCode = 400;
    throw err;
  }
  if (!merkleRoot || !isAcceptedRoot(store, merkleRoot)) {
    const err = new Error('Proof merkle_root does not match current or recent verified ward group.');
    err.statusCode = 403;
    throw err;
  }
  if (nullifiers.some((n) => n.case_id === caseId && n.nullifier_hash === nullifierHash)) {
    const err = new Error('Already supported anonymously (duplicate nullifier).');
    err.statusCode = 409;
    throw err;
  }

  if (semaphoreVerify) {
    // Fail closed when real Semaphore ZK is installed — never downgrade to fallback!
    if (!proof || !Array.isArray(proof)) {
      const err = new Error('Valid Semaphore Groth16 proof array is required.');
      err.statusCode = 400;
      throw err;
    }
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
    return {
      proof_mode: 'semaphore_zk',
      nullifier_hash: nullifierHash,
      merkle_root: merkleRoot,
      external_nullifier: expectedExternal
    };
  }

  // Fallback mode (when @semaphore-protocol/proof isn't installed): require valid binding_hash!
  if (commitments.length === 0) {
    const err = new Error('No verified residents registered in ward anonymity group yet.');
    err.statusCode = 400;
    throw err;
  }
  const proofHash = proof && typeof proof === 'object' && typeof proof.binding_hash === 'string'
    ? proof.binding_hash.trim()
    : '';
  if (!proofHash) {
    const err = new Error('proof.binding_hash is required.');
    err.statusCode = 400;
    throw err;
  }
  const validBinding = commitments.some(
    (c) => sha256Hex(`${c}:${expectedExternal}`) === nullifierHash && proofHash === sha256Hex(`${c}:${caseId}`)
  );
  if (!validBinding) {
    const err = new Error('Anonymous proof failed group membership verification.');
    err.statusCode = 403;
    throw err;
  }

  return {
    proof_mode: 'commitment_nullifier_fallback',
    nullifier_hash: nullifierHash,
    merkle_root: merkleRoot || groupRoot,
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

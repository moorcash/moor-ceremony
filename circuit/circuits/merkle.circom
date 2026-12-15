pragma circom 2.2.3;

// Merkle membership for the per-chain tree (proposal T4, hash-and-tree.md 5.4): node at height h + 1 is
// Poseidon2Compress(tag "MOOR/v1/node/L<h>")(left, right). Cost per level: 240 (hash) + 1 (boolean) + 1 (swap).

include "poseidon2.circom";

// The ASCII label "MOOR/v1/node/L" followed by the two-digit height, read as a big-endian integer. Must match
// nodeTag() in src/merkle.ts; the tests compare roots, so a mismatch fails them.
function merkleNodeTag(height) {
    var prefix = 0;
    var label[14] = [77, 79, 79, 82, 47, 118, 49, 47, 110, 111, 100, 101, 47, 76];
    for (var i = 0; i < 14; i++) {
        prefix = prefix * 256 + label[i];
    }
    return (prefix * 256 + 48 + height \ 10) * 256 + 48 + height % 10;
}

// Root of the path from `leaf`. pathIndices[h] = 1 means the running node is the right child at height h. The
// caller must derive pathIndices from the leaf position it uses elsewhere (e.g. the nullifier), never take them as
// a separate witness (hash-and-tree.md 5.4, position binding).
template MerkleRoot(DEPTH) {
    signal input leaf;
    signal input pathElements[DEPTH];
    signal input pathIndices[DEPTH];
    signal output root;

    assert(DEPTH >= 1 && DEPTH <= 32);

    component hashers[DEPTH];
    signal swap[DEPTH];
    signal node[DEPTH + 1];
    node[0] <== leaf;

    for (var h = 0; h < DEPTH; h++) {
        pathIndices[h] * (pathIndices[h] - 1) === 0;

        // left = bit ? sibling : node, right = bit ? node : sibling, in one constraint.
        swap[h] <== pathIndices[h] * (pathElements[h] - node[h]);
        hashers[h] = Poseidon2Compress(merkleNodeTag(h));
        hashers[h].in[0] <== node[h] + swap[h];
        hashers[h].in[1] <== pathElements[h] - swap[h];
        node[h + 1] <== hashers[h].out;
    }
    root <== node[DEPTH];
}

// Accepts exactly when `leaf` sits in the tree with root `root` at the position given by pathIndices.
template MerkleInclusion(DEPTH) {
    signal input root;
    signal input leaf;
    signal input pathElements[DEPTH];
    signal input pathIndices[DEPTH];

    component computed = MerkleRoot(DEPTH);
    computed.leaf <== leaf;
    computed.pathElements <== pathElements;
    computed.pathIndices <== pathIndices;
    root === computed.root;
}

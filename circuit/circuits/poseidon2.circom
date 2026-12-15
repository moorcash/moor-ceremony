pragma circom 2.2.3;

// Poseidon2 over BLS12-381 Fr, reference instance POSEIDON2_BLS_3_PARAMS (t = 3, alpha = 5, R_F = 8, R_P = 56),
// the instance ADR-0022 D1 fixes for every MOOR hash. Compile with --prime bls12381.
//
// The linear layers are kept in `var`s as linear combinations of signals: they cost no constraints, so the only
// constraints are the 3 per S-box, 80 S-boxes per permutation (240 R1CS).

include "poseidon2_constants.circom";

// x^5 in three constraints.
template Poseidon2Sbox() {
    signal input in;
    signal output out;

    signal x2 <== in * in;
    signal x4 <== x2 * x2;
    out <== x4 * in;
}

template Poseidon2Permutation() {
    signal input in[3];
    signal output out[3];

    var RC[64][3] = POSEIDON2_T3_ROUND_CONSTANTS();
    var ROUNDS_FULL_HALF = 4;
    var ROUNDS_PARTIAL = 56;

    component fullSbox[2 * ROUNDS_FULL_HALF][3];
    component partialSbox[ROUNDS_PARTIAL];

    var s[3];
    var sum;

    // M_E = circ(2, 1, 1) before the first round, as in the reference.
    sum = in[0] + in[1] + in[2];
    for (var i = 0; i < 3; i++) {
        s[i] = in[i] + sum;
    }

    for (var r = 0; r < 2 * ROUNDS_FULL_HALF + ROUNDS_PARTIAL; r++) {
        if (r < ROUNDS_FULL_HALF || r >= ROUNDS_FULL_HALF + ROUNDS_PARTIAL) {
            var f = r < ROUNDS_FULL_HALF ? r : r - ROUNDS_PARTIAL;
            for (var i = 0; i < 3; i++) {
                fullSbox[f][i] = Poseidon2Sbox();
                fullSbox[f][i].in <== s[i] + RC[r][i];
                s[i] = fullSbox[f][i].out;
            }
            sum = s[0] + s[1] + s[2];
            for (var i = 0; i < 3; i++) {
                s[i] = s[i] + sum;
            }
        } else {
            var p = r - ROUNDS_FULL_HALF;
            partialSbox[p] = Poseidon2Sbox();
            partialSbox[p].in <== s[0] + RC[r][0];
            s[0] = partialSbox[p].out;
            // M_I = J + diag(1, 1, 2): the published internal matrix for t = 3.
            sum = s[0] + s[1] + s[2];
            s[0] = s[0] + sum;
            s[1] = s[1] + sum;
            s[2] = 2 * s[2] + sum;
        }
    }

    for (var i = 0; i < 3; i++) {
        out[i] <== s[i];
    }
}

// 2-to-1 compression: permute [TAG, left, right] and keep cell 1. TAG is a circuit constant in the capacity cell
// (hash-and-tree.md 5.2), e.g. the per-level Merkle node tag.
template Poseidon2Compress(TAG) {
    signal input in[2];
    signal output out;

    assert(TAG >= 1 && TAG < 2 ** 248);

    component perm = Poseidon2Permutation();
    perm.in[0] <== TAG;
    perm.in[1] <== in[0];
    perm.in[2] <== in[1];
    out <== perm.out[1];
}

// Fixed-length sponge, rate 2, output cell 1. The capacity starts at TAG + N * 2^248 so the tag and the input
// length both separate domains; odd N is padded with one zero. Must match spongeCapacity() and hash() in src/hash.ts.
template Poseidon2Sponge(N, TAG) {
    signal input in[N];
    signal output out;

    assert(N >= 1 && N <= 63);
    assert(TAG >= 1 && TAG < 2 ** 248);

    var BLOCKS = (N + 1) \ 2;
    component perm[BLOCKS];

    var s[3] = [TAG + N * 2 ** 248, 0, 0];
    for (var b = 0; b < BLOCKS; b++) {
        var second = 2 * b + 1 < N ? in[2 * b + 1] : 0;
        perm[b] = Poseidon2Permutation();
        perm[b].in[0] <== s[0];
        perm[b].in[1] <== s[1] + in[2 * b];
        perm[b].in[2] <== s[2] + second;
        for (var i = 0; i < 3; i++) {
            s[i] = perm[b].out[i];
        }
    }
    out <== s[1];
}

pragma circom 2.2.3;

// The join-split with two lanes (ADR-0023 R1), as changed before the phase-2 ceremony by ADR-0030 P1 to P3 (design in
// p2-private-swap-proposal.md 5.1):
//   main lane: inputs 0, 1 in the input asset and outputs 0 to 3, each in the input asset or, by a private selector
//              bit, in the output asset; a public amount in the input asset and a public amount in the output asset;
//   fee lane:  input 2 and output 4, the native coin (public fee_asset), paying the relayer fee and the refund
//              (no MOOR fee on them, ADR-0033 F1).
// Deposit, send and withdrawal set publicAmountOut = 0, so every output-asset note has value 0; a Private Swap sets it
// to the swap's minimum output. Every transaction has this shape; unused slots carry zero-value dummy notes.
//
// Every note is committed in two steps (ADR-0030 P2): P = H(note-owner; owner, rho, rcm, label), then
// cm = H(note-cm; D, value, asset_id, P), so a contract that knows only P can finish a note whose value it learns
// after the proof without learning its owner or its label.
//
// Compliance layer (ADR-0032 R1, ADR-0034): each note carries one blinded deposit label inside P. A deposit with two
// dummy main inputs labels its outputs H(label; D, nf_0, s) with a secret s of the depositor; other transactions
// inherit the label of their real inputs, and merging two labels (or a deposit with a real input) gives a mixed label.
// With a non-zero public assocRoot, the main and fee-lane labels must be leaves of that association tree; root 0
// turns the checks off, so a transaction never depends on any set.

include "bits.circom";
include "jubjub.circom";
include "merkle.circom";
include "poseidon2.circom";

// ASCII labels read as big-endian integers; must match the tags in src/note.ts (the circuit-vs-TypeScript tests
// compare every commitment and nullifier, so a mismatch fails them).
function noteCommitmentTag() {
    return 0x4d4f4f522f76312f6e6f74652d636d; // "MOOR/v1/note-cm"
}

// Provisional label: ADR-0030 names the tag "note-owner"; the "MOOR/v1/" prefix follows the hash-and-tree.md 5.2
// registry, which does not list this tag yet.
function noteOwnerTag() {
    return 0x4d4f4f522f76312f6e6f74652d6f776e6572; // "MOOR/v1/note-owner"
}

function nullifierTag() {
    return 0x4d4f4f522f76312f6e66; // "MOOR/v1/nf"
}

function ownerKeyTag() {
    return 0x4d4f4f522f76312f6f776e6572; // "MOOR/v1/owner"
}

function diversifiedOwnerTag() {
    return 0x4d4f4f522f76312f6f776e65722d64; // "MOOR/v1/owner-d"
}

function rhoTag() {
    return 0x4d4f4f522f76312f72686f; // "MOOR/v1/rho"
}

function labelTag() {
    return 0x4d4f4f522f76312f6c6162656c; // "MOOR/v1/label"
}

function labelMixTag() {
    return 0x4d4f4f522f76312f6c6162656c2d6d6978; // "MOOR/v1/label-mix"
}

// out = x == 0 ? 1 : 0.
template IsZero() {
    signal input in;
    signal output out;
    signal inverse <-- in != 0 ? 1 / in : 0;
    out <== 1 - in * inverse;
    in * out === 0;
}

// out = sel ? a : b, for a boolean sel the caller constrains.
template Select() {
    signal input sel;
    signal input a;
    signal input b;
    signal output out;
    out <== sel * (a - b) + b;
}

// P = H(note-owner; owner, rho, rcm, label).
template NoteOwner() {
    signal input owner;
    signal input rho;
    signal input rcm;
    signal input label;
    signal output out;

    component p = Poseidon2Sponge(4, noteOwnerTag());
    p.in[0] <== owner;
    p.in[1] <== rho;
    p.in[2] <== rcm;
    p.in[3] <== label;
    out <== p.out;
}

// cm = H(note-cm; D, value, asset_id, P) with P = H(note-owner; owner, rho, rcm, label).
template NoteCommitment() {
    signal input domain;
    signal input value;
    signal input assetId;
    signal input owner;
    signal input rho;
    signal input rcm;
    signal input label;
    signal output out;

    component p = NoteOwner();
    p.owner <== owner;
    p.rho <== rho;
    p.rcm <== rcm;
    p.label <== label;

    component h = Poseidon2Sponge(4, noteCommitmentTag());
    h.in[0] <== domain;
    h.in[1] <== value;
    h.in[2] <== assetId;
    h.in[3] <== p.out;
    out <== h.out;
}

// One spent note: range, ownership through owner_d = H(ok, d), commitment, membership (skipped only at value 0),
// and the nullifier at the position the path bits encode (plus 2^DEPTH for a zero-value dummy).
template SpendNote(DEPTH) {
    signal input domain;
    signal input root;
    signal input ownerKey;
    signal input nk;
    signal input assetId;
    signal input value;
    signal input rho;
    signal input rcm;
    signal input label;
    signal input diversifier;
    signal input pathElements[DEPTH];
    signal input pathIndices[DEPTH];
    signal output nullifier;
    signal output isDummy;

    component valueBits = Num2Bits(128);
    valueBits.in <== value;

    component owner = Poseidon2Sponge(2, diversifiedOwnerTag());
    owner.in[0] <== ownerKey;
    owner.in[1] <== diversifier;

    component cm = NoteCommitment();
    cm.domain <== domain;
    cm.value <== value;
    cm.assetId <== assetId;
    cm.owner <== owner.out;
    cm.rho <== rho;
    cm.rcm <== rcm;
    cm.label <== label;

    component path = MerkleRoot(DEPTH);
    path.leaf <== cm.out;
    path.pathElements <== pathElements;
    path.pathIndices <== pathIndices;

    // A zero-value input may be a dummy that is not in the tree; any other value must be a member.
    value * (root - path.root) === 0;

    // isDummy = (value == 0), forced by the two constraints: value != 0 gives isDummy = 0, value = 0 gives 1.
    // A dummy's nullifier is taken at position + 2^DEPTH, which no leaf has. Without this, a zero-value dummy
    // that copies a real note's rho and position under the owner's nk (known to any full viewing key holder or
    // delegated prover) would publish that note's nullifier and burn it without ask.
    component zero = IsZero();
    zero.in <== value;
    isDummy <== zero.out;

    // Position binding (hash-and-tree.md 5.4): the nullifier's position is the number the boolean path bits
    // encode, so one note cannot be opened at its leaf while its nullifier names another position. The 32 bits
    // are also the range check position < 2^32, which keeps real positions apart from the dummy offset 2^DEPTH.
    var position = 0;
    for (var h = 0; h < DEPTH; h++) {
        position += pathIndices[h] * (1 << h);
    }

    component nf = Poseidon2Sponge(4, nullifierTag());
    nf.in[0] <== domain;
    nf.in[1] <== nk;
    nf.in[2] <== rho;
    nf.in[3] <== position + isDummy * (1 << DEPTH);
    nullifier <== nf.out;
}

// One created note: range and commitment. rho is computed by the caller from the nullifiers.
template NewNote() {
    signal input domain;
    signal input assetId;
    signal input value;
    signal input owner;
    signal input rho;
    signal input rcm;
    signal input label;
    signal output commitment;

    component valueBits = Num2Bits(128);
    valueBits.in <== value;

    component cm = NoteCommitment();
    cm.domain <== domain;
    cm.value <== value;
    cm.assetId <== assetId;
    cm.owner <== owner;
    cm.rho <== rho;
    cm.rcm <== rcm;
    cm.label <== label;
    commitment <== cm.out;
}

template JoinSplit(DEPTH, ASSOC_DEPTH) {
    // Public inputs, in this order (circom orders public inputs by declaration). The order is provisional: ADR-0030
    // leaves it to be recorded when the circuit is frozen.
    signal input root;
    signal input nullifier[3];
    signal input commitment[5];
    signal input publicAmount;
    signal input publicAsset;
    signal input publicAmountOut;
    signal input publicAssetOut;
    signal input relayerFee;
    signal input refund;
    signal input feeAsset;
    signal input extDataHash;
    signal input domain;
    // Root of the association set the user proves against, or 0 for no proof (ADR-0034 C1, C2).
    signal input assocRoot;
    // P of a swap's surplus note, which the Pool finishes with the surplus value (ADR-0030 P5, bound by ADR-0034 C3).
    // Free when publicAmountOut is 0, that is outside a swap.
    signal input surplusP;

    // Private inputs. One spending key per transaction: every input, dummies included, belongs to it.
    signal input ask;
    signal input nk;
    signal input assetId;
    signal input assetOut;
    signal input publicAmountNegative;
    signal input inValue[3];
    signal input inRho[3];
    signal input inRcm[3];
    signal input inLabel[3];
    signal input inDiversifier[3];
    signal input inPathElements[3][DEPTH];
    signal input inPathIndices[3][DEPTH];
    signal input outValue[5];
    signal input outOwner[5];
    signal input outRcm[5];
    // 1 when main output j is in the output asset, 0 when it is in the input asset.
    signal input outSelector[4];
    // The depositor's secret in a deposit label; free in any other transaction.
    signal input depositSecret;
    // Paths of the main label and the fee-lane label in the association tree; free when the check is off.
    signal input assocPathElements[2][ASSOC_DEPTH];
    signal input assocPathIndices[2][ASSOC_DEPTH];
    // The surplus note's owner and rcm; free outside a swap.
    signal input surplusOwner;
    signal input surplusRcm;

    var FEE_IN = 2;
    var FEE_OUT = 4;
    var MAIN_OUT = 4;

    // Ownership (option c'): A = [ask]B in the circuit, ok = H(owner; A.u, A.v, nk).
    component spendKey = SpendAuthKey();
    spendKey.ask <== ask;
    component ownerKey = Poseidon2Sponge(3, ownerKeyTag());
    ownerKey.in[0] <== spendKey.out[0];
    ownerKey.in[1] <== spendKey.out[1];
    ownerKey.in[2] <== nk;

    component spend[3];
    for (var i = 0; i < 3; i++) {
        spend[i] = SpendNote(DEPTH);
        spend[i].domain <== domain;
        spend[i].root <== root;
        spend[i].ownerKey <== ownerKey.out;
        spend[i].nk <== nk;
        if (i == FEE_IN) {
            spend[i].assetId <== feeAsset;
        } else {
            spend[i].assetId <== assetId;
        }
        spend[i].value <== inValue[i];
        spend[i].rho <== inRho[i];
        spend[i].rcm <== inRcm[i];
        spend[i].label <== inLabel[i];
        spend[i].diversifier <== inDiversifier[i];
        spend[i].pathElements <== inPathElements[i];
        spend[i].pathIndices <== inPathIndices[i];
        nullifier[i] === spend[i].nullifier;
    }

    // The three nullifiers are pairwise distinct, so no note is spent twice in one proof (the contract also
    // rejects repeats, spec 7).
    signal nullifierDiffInverse[3];
    var pairs[3][2] = [[0, 1], [0, 2], [1, 2]];
    for (var k = 0; k < 3; k++) {
        var diff = spend[pairs[k][0]].nullifier - spend[pairs[k][1]].nullifier;
        nullifierDiffInverse[k] <-- diff != 0 ? 1 / diff : 0;
        diff * nullifierDiffInverse[k] === 1;
    }

    // Main output j is in asset_j = assetId + s_j * (assetOut - assetId), and outValueOut[j] = s_j * value_j is the
    // part of it that counts in the output asset.
    signal outAsset[MAIN_OUT];
    signal outValueOut[MAIN_OUT];
    for (var j = 0; j < MAIN_OUT; j++) {
        outSelector[j] * (outSelector[j] - 1) === 0;
        outAsset[j] <== assetId + outSelector[j] * (assetOut - assetId);
        outValueOut[j] <== outSelector[j] * outValue[j];
    }

    // Labels (ADR-0034 C3). A dummy input's label is a free witness, so only real inputs pass a label on.
    signal real0 <== 1 - spend[0].isDummy;
    signal real1 <== 1 - spend[1].isDummy;
    signal bothReal <== real0 * real1;
    signal anyReal <== real0 + real1 - bothReal;

    // Two real main inputs: their common label, or the mix of two different labels.
    component sameLabel = IsZero();
    sameLabel.in <== inLabel[0] - inLabel[1];
    component mixPair = Poseidon2Sponge(2, labelMixTag());
    mixPair.in[0] <== inLabel[0];
    mixPair.in[1] <== inLabel[1];
    component pairLabel = Select();
    pairLabel.sel <== sameLabel.out;
    pairLabel.a <== inLabel[0];
    pairLabel.b <== mixPair.out;

    signal fromPair <== bothReal * pairLabel.out;
    signal fromFirst <== (real0 - bothReal) * inLabel[0];
    signal fromSecond <== (real1 - bothReal) * inLabel[1];
    signal realLabel <== fromPair + fromFirst + fromSecond;

    // A deposit's label, H(label; D, nf_0, s): nf_0 never repeats, and s keeps it from being recomputed from public
    // data (L1b). A positive public amount is a deposit.
    component depositLabel = Poseidon2Sponge(3, labelTag());
    depositLabel.in[0] <== domain;
    depositLabel.in[1] <== spend[0].nullifier;
    depositLabel.in[2] <== depositSecret;
    component amountZero = IsZero();
    amountZero.in <== publicAmount;
    signal isDeposit <== (1 - amountZero.out) * (1 - publicAmountNegative);

    // A deposit next to a real input mixes the two, so a small deposit cannot relabel a real note.
    component mixDeposit = Poseidon2Sponge(2, labelMixTag());
    mixDeposit.in[0] <== realLabel;
    mixDeposit.in[1] <== depositLabel.out;
    component realOrMixed = Select();
    realOrMixed.sel <== isDeposit;
    realOrMixed.a <== mixDeposit.out;
    realOrMixed.b <== realLabel;
    component mainLabel = Select();
    mainLabel.sel <== anyReal;
    mainLabel.a <== realOrMixed.out;
    mainLabel.b <== depositLabel.out;

    // Association membership (ADR-0034 C1, C9): on only for a non-zero root and a lane with a real input. The leaf is
    // the label itself; the tree hashes as the commitment tree does.
    component rootZero = IsZero();
    rootZero.in <== assocRoot;
    signal checkMain <== (1 - rootZero.out) * anyReal;
    signal checkFee <== (1 - rootZero.out) * (1 - spend[FEE_IN].isDummy);
    component assoc[2];
    for (var k = 0; k < 2; k++) {
        assoc[k] = MerkleRoot(ASSOC_DEPTH);
        assoc[k].pathElements <== assocPathElements[k];
        assoc[k].pathIndices <== assocPathIndices[k];
    }
    assoc[0].leaf <== mainLabel.out;
    assoc[1].leaf <== inLabel[FEE_IN];
    checkMain * (assocRoot - assoc[0].root) === 0;
    checkFee * (assocRoot - assoc[1].root) === 0;

    // rho_j = H(rho; nf_0, nf_1, nf_fee, j): the sender cannot choose rho, and it is unique per output.
    component rho[5];
    component newNote[5];
    for (var j = 0; j < 5; j++) {
        rho[j] = Poseidon2Sponge(4, rhoTag());
        for (var i = 0; i < 3; i++) {
            rho[j].in[i] <== spend[i].nullifier;
        }
        rho[j].in[3] <== j;

        newNote[j] = NewNote();
        newNote[j].domain <== domain;
        if (j == FEE_OUT) {
            newNote[j].assetId <== feeAsset;
        } else {
            newNote[j].assetId <== outAsset[j];
        }
        newNote[j].value <== outValue[j];
        newNote[j].owner <== outOwner[j];
        newNote[j].rho <== rho[j].out;
        newNote[j].rcm <== outRcm[j];
        if (j == FEE_OUT) {
            newNote[j].label <== inLabel[FEE_IN];
        } else {
            newNote[j].label <== mainLabel.out;
        }
        commitment[j] === newNote[j].commitment;
    }

    // The swap's surplus note is the next output, rho_s = H(rho; nf_0, nf_1, nf_fee, 5), and carries the main label,
    // so a surplus cannot take a label its inputs do not have.
    component surplusRho = Poseidon2Sponge(4, rhoTag());
    for (var i = 0; i < 3; i++) {
        surplusRho.in[i] <== spend[i].nullifier;
    }
    surplusRho.in[3] <== 5;
    component surplus = NoteOwner();
    surplus.owner <== surplusOwner;
    surplus.rho <== surplusRho.out;
    surplus.rcm <== surplusRcm;
    surplus.label <== mainLabel.out;
    publicAmountOut * (surplusP - surplus.out) === 0;

    // Main lane, input asset. publicAmount is +amount (deposit) or r - amount (withdrawal, swap input); the sign bit
    // and a 128-bit magnitude rule out any other field element, so the balance below holds over the integers (every
    // term is below 2^128 and r > 2^254).
    publicAmountNegative * (publicAmountNegative - 1) === 0;
    signal publicAmountMagnitude <== publicAmount * (1 - 2 * publicAmountNegative);
    component magnitudeBits = Num2Bits(128);
    magnitudeBits.in <== publicAmountMagnitude;

    var mainOutIn = 0;
    var mainOutOut = 0;
    for (var j = 0; j < MAIN_OUT; j++) {
        mainOutIn += outValue[j] - outValueOut[j];
        mainOutOut += outValueOut[j];
    }
    inValue[0] + inValue[1] + publicAmount === mainOutIn;
    // A non-zero public amount moves the input asset and no other (proposal T4).
    publicAmount * (publicAsset - assetId) === 0;

    // Main lane, output asset: the output-asset notes add up to publicAmountOut, below 2^128 (each value is range
    // checked, so their sum is exact). It is 0 outside a swap, which leaves every output-asset note at value 0.
    publicAmountOut === mainOutOut;
    component amountOutBits = Num2Bits(128);
    amountOutBits.in <== publicAmountOut;
    // A non-zero public amount out is in the output asset and no other.
    publicAmountOut * (publicAssetOut - assetOut) === 0;

    // Fee lane, native coin: in = out + relayer fee + refund, each term below 2^128 (no MOOR fee, ADR-0033 F1).
    component relayerFeeBits = Num2Bits(128);
    relayerFeeBits.in <== relayerFee;
    component refundBits = Num2Bits(128);
    refundBits.in <== refund;
    inValue[FEE_IN] === outValue[FEE_OUT] + relayerFee + refund;

    // extDataHash is in no other constraint; the square keeps it bound by the proof.
    signal extDataHashSquare <== extDataHash * extDataHash;
}

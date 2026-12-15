pragma circom 2.2.3;

// Jubjub over the BLS12-381 scalar field: -u^2 + v^2 = 1 + d u^2 v^2, d = -10240/10241 (the standard Jubjub
// parameters). Spend authority (ADR-0022 D2, proposal T2 option c'): the circuit computes A = [ask]B itself, so the
// prover must know ask; no signature is checked.

include "bits.circom";

// Field division: circom's `/` multiplies by the inverse modulo r.
function jubjubD() {
    return -10240 / 10241;
}

// The spend authorization base point B. Must equal SPEND_AUTH_GENERATOR in src/jubjub.ts, which a test re-derives
// from its hash-and-increment definition; the circuit-vs-TypeScript test of A then pins this copy.
function spendAuthGenerator() {
    return [
        46596311167088379451049055571668054010221541022645974356409661055883140137490,
        7440695724243675087245455470238967813300890920959538542778787548473397260288
    ];
}

function jubjubAddConstant(p, q) {
    var t = jubjubD() * p[0] * q[0] * p[1] * q[1];
    var r[2];
    r[0] = (p[0] * q[1] + p[1] * q[0]) / (1 + t);
    r[1] = (p[1] * q[1] + p[0] * q[0]) / (1 - t);
    return r;
}

// table[w][j] = [j * 8^w] B for 84 windows of 3 bits (252 bits), j = 0..7. Entry 0 is the identity (0, 1); that
// is safe because the addition below is complete on Jubjub (a = -1 is a square, d is not).
function spendAuthTable() {
    var table[84][8][2];
    var base[2] = spendAuthGenerator();
    for (var w = 0; w < 84; w++) {
        table[w][0][0] = 0;
        table[w][0][1] = 1;
        for (var j = 1; j < 8; j++) {
            table[w][j] = jubjubAddConstant(table[w][j - 1], base);
        }
        base = jubjubAddConstant(table[w][7], base);
    }
    return table;
}

// Complete twisted Edwards addition with a = -1, 6 constraints. The denominators 1 +- d*u1*u2*v1*v2 are never
// zero for points on the curve, and both inputs always are (table entries and sums of them).
template JubjubAdd() {
    signal input p[2];
    signal input q[2];
    signal output out[2];

    var d = jubjubD();
    signal beta <== p[0] * q[1];
    signal gamma <== p[1] * q[0];
    signal delta <== (p[0] + p[1]) * (q[0] + q[1]);
    signal tau <== beta * gamma;

    out[0] <-- (beta + gamma) / (1 + d * tau);
    out[0] * (1 + d * tau) === beta + gamma;
    // delta - beta - gamma = u1*u2 + v1*v2.
    out[1] <-- (delta - beta - gamma) / (1 - d * tau);
    out[1] * (1 - d * tau) === delta - beta - gamma;
}

// A = [ask]B with 3-bit windows: per window one product b0*b1 and one product for each coordinate pick the entry
// as a multilinear polynomial in the three bits, then one complete addition. ask is taken as 252 bits, enough for
// any scalar below r_J (< 2^252); a scalar of r_J or more only gives another name for the same A, which does not
// help anyone who does not know a discrete log.
template SpendAuthKey() {
    signal input ask;
    signal output out[2];

    var WINDOWS = 84;
    var table[84][8][2] = spendAuthTable();

    component bits = Num2Bits(3 * WINDOWS);
    bits.in <== ask;

    signal b01[WINDOWS];
    signal high[WINDOWS][2];
    signal entry[WINDOWS][2];
    component adders[WINDOWS - 1];

    for (var w = 0; w < WINDOWS; w++) {
        var b0 = bits.out[3 * w];
        var b1 = bits.out[3 * w + 1];
        var b2 = bits.out[3 * w + 2];
        b01[w] <== b0 * b1;
        for (var c = 0; c < 2; c++) {
            // Low half (b2 = 0) and the difference to the high half, each as a + b*b0 + c*b1 + e*b0*b1.
            var lo[4];
            var hi[4];
            for (var k = 0; k < 4; k++) {
                lo[k] = table[w][k][c];
                hi[k] = table[w][4 + k][c] - table[w][k][c];
            }
            high[w][c] <== b2 * (hi[0] + (hi[1] - hi[0]) * b0 + (hi[2] - hi[0]) * b1
                + (hi[3] - hi[2] - hi[1] + hi[0]) * b01[w]);
            entry[w][c] <== lo[0] + (lo[1] - lo[0]) * b0 + (lo[2] - lo[0]) * b1
                + (lo[3] - lo[2] - lo[1] + lo[0]) * b01[w] + high[w][c];
        }
        if (w > 0) {
            adders[w - 1] = JubjubAdd();
            adders[w - 1].q <== entry[w];
            if (w == 1) {
                adders[0].p <== entry[0];
            } else {
                adders[w - 1].p <== adders[w - 2].out;
            }
        }
    }
    out <== adders[WINDOWS - 2].out;
}

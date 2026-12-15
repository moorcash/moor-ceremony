pragma circom 2.2.3;

// Little-endian bit decomposition. With N <= 253 the decomposition is unique (2^253 < r), so it doubles as the
// range check `in < 2^N`: the 128-bit value checks of ADR-0022 D5 and the 252-bit spending key both use it.
template Num2Bits(N) {
    signal input in;
    signal output out[N];

    assert(N >= 1 && N <= 253);

    var sum = 0;
    var weight = 1;
    for (var i = 0; i < N; i++) {
        out[i] <-- (in >> i) & 1;
        out[i] * (out[i] - 1) === 0;
        sum += out[i] * weight;
        weight += weight;
    }
    sum === in;
}

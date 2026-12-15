pragma circom 2.2.3;

// A two-constraint circuit, so the coordinator's tests run in seconds.
template Tiny() {
    signal input a;
    signal input b;
    signal output c;
    signal d <== a * b;
    c <== d * a;
}

component main {public [a]} = Tiny();

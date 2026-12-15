# MOOR trusted-setup ceremony

MOOR is a private balance app: deposits, private sends, withdrawals and private swaps on EVM chains, proved with
Groth16 on BLS12-381. A Groth16 key is only safe if nobody knows the random values used to make it. This ceremony
makes MOOR's production key in public, so that no single person, MOOR included, ever holds those values.

It is safe as long as **one** contributor, anywhere in the chain, generated their randomness honestly and threw it
away. You do not have to trust MOOR or anyone else; you only have to believe that one of the contributors, possibly
you, did that.

**Status: not started.** The schedule, the invited contributors and the beacon will be announced here before the
first contribution. MOOR has taken no real funds and will not before an independent cryptographic review.

## What is being set up

One circuit, `JoinSplit(32, 24)`, frozen before the ceremony. Its sources are in [`circuit/`](circuit). Any change to
them would need a new ceremony.

| | |
|---|---|
| Curve | BLS12-381 |
| Compiler | circom 2.2.3 (the `circom2` 0.2.23 npm package), `--O2` |
| Constraints | 52,074 |
| Public inputs | 20 |
| r1cs SHA-256 | `0af6ab281133c2fddf9bf247209dd8ebf4d520c4e31ae7f275d15bf7085a8795` |
| Source hashes | [`circuit/SHA256SUMS`](circuit/SHA256SUMS) |

Check it yourself (Node.js 20 or later):

```sh
npm install
npm run check-sources   # every circuit file against circuit/SHA256SUMS
npm run compile         # prints the r1cs SHA-256; it must equal the value above
```

## How it runs

There are two phases, run together in one public round:

1. **Phase 1, Powers of Tau.** Generic to any circuit of this size. There is no public BLS12-381 Powers of Tau that
   snarkjs can use as it is, so MOOR runs its own, in public, with the same contributors as phase 2.
2. **Phase 2.** Specific to the frozen circuit above.

Contributors take turns. Each one downloads the latest file, adds their own randomness on their own machine, and
sends the result back. MOOR, as coordinator, checks every returned file with snarkjs before accepting it and
publishes it with its hash in [`TRANSCRIPT.md`](TRANSCRIPT.md). The coordinator cannot learn anyone's randomness;
it could only refuse or reorder contributions, which is why every step is published.

After the last contribution, a public random beacon closes each phase: a future drand `quicknet` round, announced
before it is drawn, so nobody can know its value while contributing.

## Contributing

You can contribute under your name or anonymously. Only the contribution hash has to be published.

You need Node.js 20 or later and about 1 GB of free disk space. A turn takes a few minutes on an ordinary laptop.

1. Tell the coordinator you want a turn (the channel will be listed here when the ceremony opens). You get a link
   to the latest file.
2. If you can, use a machine you trust and disconnect it from the network while you contribute.
3. Run your contribution with snarkjs. It asks for some random text; type anything, it is mixed with system
   randomness. Phase 1:

   ```sh
   npx snarkjs@0.7.6 powersoftau contribute pot_<N>.ptau pot_<N+1>.ptau --name="<your name or a nickname>"
   ```

   Phase 2:

   ```sh
   npx snarkjs@0.7.6 zkey contribute joinsplit_32_<N>.zkey joinsplit_32_<N+1>.zkey --name="<your name or a nickname>"
   ```

4. snarkjs prints your **contribution hash** (the lines after `Contribution Response Hash`). Publish it yourself, through a channel you control (a signed message, a
   post, a gist), before you send the file back. That way nobody, the coordinator included, can swap your
   contribution for another.
5. Send the new file back through the link you were given.
6. Delete the files, then restart the machine, so your randomness is gone.

If you contribute to phase 1, please also contribute to phase 2 in the same session: a phase with fewer
contributions is the weaker one.

## Verifying

Anyone can check the whole chain once files are published:

```sh
npx snarkjs@0.7.6 powersoftau verify pot_final.ptau
npx snarkjs@0.7.6 zkey verify build/joinsplit_32.r1cs pot_final.ptau joinsplit_32_final.zkey
```

The first checks every phase-1 contribution and the beacon; the second checks that the final key belongs to the
frozen circuit and to that phase 1, and lists every phase-2 contribution hash. Compare those hashes with the ones
in [`TRANSCRIPT.md`](TRANSCRIPT.md) and with what each contributor published.

The large files (the `.ptau` and `.zkey` files, over 100 MB) are attached to this repository's releases, not
committed.

## The coordinator

Phase 2 is also open in the browser, from the MOOR app's `/ceremony` page: the page downloads the latest key, adds randomness in the browser and uploads the result. The randomness never leaves the
browser. The service that queues contributors and checks each upload is in [`coordinator/`](coordinator), so anyone
can see what it does:

- one contributor at a time, 15 minutes per turn;
- every upload must verify against the frozen r1cs and the final phase 1 (`zkey verify`) and list exactly the accepted
  contributions plus one, or it is refused and the turn passes on;
- accepted keys and `transcript.json` are kept on disk; `node coordinator/transcript.mjs <dir>` writes the phase-2
  table of [`TRANSCRIPT.md`](TRANSCRIPT.md) from it.

```sh
npm test                       # coordinator tests on a tiny circuit
CEREMONY_DIR=... CEREMONY_R1CS=build/joinsplit_32.r1cs CEREMONY_PTAU=... ALLOWED_ORIGIN=... npm run coordinator
```

## Deploying the coordinator

It runs on Cloudflare (ADR-0041): a Worker serves the key files straight from an R2 bucket and sends every other
`/api` request to one coordinator container, which keeps the queue and checks each upload. Deploying needs your own
Cloudflare account and Docker; nothing here holds credentials.

1. Create the bucket and an R2 API token with read and write access to it only:

   ```sh
   npx wrangler login
   npx wrangler r2 bucket create moor-ceremony
   ```

2. Put the phase-1 result and the starting key in it (made with the command-line tooling, phase 1 at 2^18):

   ```sh
   npx wrangler r2 object put moor-ceremony/pot_final.ptau --file pot_final.ptau --remote
   npx wrangler r2 object put moor-ceremony/joinsplit_32_0000.zkey --file joinsplit_32_0000.zkey --remote
   ```

3. Set the secrets the container needs (the endpoint is `https://<account id>.r2.cloudflarestorage.com`) and the
   app's origin for CORS:

   ```sh
   npx wrangler secret put R2_ENDPOINT
   npx wrangler secret put R2_ACCESS_KEY_ID
   npx wrangler secret put R2_SECRET_ACCESS_KEY
   npx wrangler secret put ALLOWED_ORIGIN
   ```

4. Deploy, then set the app's `VITE_MOOR_CEREMONY_URL` to the Worker's URL:

   ```sh
   npx wrangler deploy
   ```

The container compiles the frozen circuit when the image is built and refuses to start unless the r1cs matches the
frozen hash. The queue lives in the container's memory, so it stays awake for 24 hours after the last request;
accepted contributions are in R2 and survive any restart.

## License

GPL-3.0-only, like the circuit it sets up. See [`LICENSE`](LICENSE).

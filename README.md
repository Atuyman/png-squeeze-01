# png-squeeze-01

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/Atuyman/png-squeeze-01/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/Atuyman/png-squeeze-01/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG optimizer for make.fun's png-squeeze-01 bounty: it rewrites each
1280x720 RGBA screenshot as the smallest valid PNG it can, every pixel decoding
back exactly — including the colour of fully transparent pixels. On the
practice set it scores **705,497** against the house baseline's 420,399
(total 557,529 bytes vs the baseline's 708,151), and on a freshly drawn
generator set **707,932** vs the baseline's 347,994.

## Run it

```sh
node main.ts
```

The program reads `/input/<id>/image.png` for each instance and writes
`/output/<id>/image.png`, creating the output directories itself. Locally:

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

## How it works

1. **Decode** the input PNG to raw RGBA (own decoder: chunk parsing, CRC
   check, zlib inflate, all five PNG row filters, colour types 0/2/3/4/6).
2. **Analyse** the pixels: distinct colour count (a palette form at most 256
   colours), whether every pixel is grey, whether every pixel is opaque, and
   whether one transparent value can be keyed with `tRNS` instead of an alpha
   channel.
3. **Screen** every form the analysis allows — palette by count, by luminance
   and by first appearance; grey, grey+alpha, RGB, RGBA — under each filter
   strategy (one fixed filter, minimum-sum, fewest-distinct-pairs, and
   per-row brute force weighed by a real deflate of the row against the
   32 KiB written before it), compressing each candidate at zlib level 6 and
   keeping the smallest, PLTE/tRNS chunk bytes counted.
4. **Finish** the winner at zlib level 9 under a few settings and keep the
   smallest stream, then write a minimal PNG: IHDR, PLTE, tRNS, one IDAT,
   IEND. Every decision is a function of the image data only, so two runs
   write identical bytes.

## Verification

- Practice set: 8/8 instances valid and exact (official scorer), score
  705,497; baseline fixed-paeth 1.0.0 scores 420,399 on the same set.
- Fresh generator set (different seed): 8/8 valid and exact, score 707,932
  vs baseline 347,994 — no overfitting to the practice images.
- Wall time 15–18 s on one CPU for the whole set (limit 60 s); peak memory
  ~300 MB (limit 512 MB); two runs byte-identical (deterministic).

## License

MIT — see `LICENSE`.

---

<sub>Entered on [make.fun](https://make.fun/?ref=yfywnefc&utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>

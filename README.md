# Squeeze screenshots into the smallest PNG

A lossless PNG recompressor for the make.fun bounty **Squeeze screenshots into the smallest PNG, 27 November 2026**.

`main.ts` (Node 22, built-in modules only) reads each screenshot from `/input/<id>/image.png` and writes the same pixels back as the smallest PNG it can build:

- the narrowest colour type that stays lossless — grey, palette, grey+alpha, RGB, or RGBA, with a `tRNS` chunk where a single transparent colour allows one (a fully transparent pixel's colour is preserved exactly);
- PNG filters chosen per row by an entropy estimate, with an all-Paeth variant tried as well and the smaller deflate kept;
- zlib at level 9, one stream, deterministic output.

![Competition](https://make.fun/badge/png-squeeze-01-run-20261127.svg)
![My rank](https://make.fun/badge/png-squeeze-01-run-20261127/yodalef/png-squeeze-20261127/rank.svg)
![Reward](https://make.fun/badge/png-squeeze-01-run-20261127/yodalef/png-squeeze-20261127/reward.svg)

[View the bounty on make.fun](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

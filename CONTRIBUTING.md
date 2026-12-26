# Contributing to @gkzlabs/image-codecs

Thanks for taking the time to contribute. This guide covers setup, the checks your change must
pass, and how releases work.

## Prerequisites

| Tool | Notes |
| ---- | ----- |
| Rust stable | with the `wasm32-unknown-unknown` target (`rustup target add wasm32-unknown-unknown`) |
| `wasm-pack` | 0.15+ — installs WASM bindings/glue |
| binaryen (`wasm-opt`) | optional locally; the build skips optimization if missing. CI installs it |
| Node.js 22+ / npm 10+ | tests, TypeScript build, package gates |
| `rustfmt` | `rustup component add rustfmt` — CI runs `cargo fmt --all --check` |

Chromium/Firefox/WebKit for the browser suite come from Playwright:
`npx playwright-core install chromium` (or use an installed Chrome via `PW_CHANNEL=chrome`).

## Getting started

```sh
git clone https://github.com/gkzlabs/image-codecs.git
cd image-codecs
npm ci
npm run build:wasm     # wasm-pack + wasm-opt per crate → src/wasm/<codec>/
npm run build          # tsc → dist/ + copy src/wasm → dist/wasm
npm run test:rust      # cargo test --workspace --release
npm test               # Vitest (Node): needs build:wasm done first
npm run test:browser   # builds, then Playwright: PW_BROWSER=chromium|firefox|webkit
```

## Repository layout

```
crates/common   validation + error codes shared by every codec
crates/avif     ravif / rav1e encoder            → src/wasm/avif/
crates/png      pure Rust PNG encoder (RGBA + indexed) → src/wasm/png/
crates/jpeg     jpeg-encoder wrapper             → src/wasm/jpeg/
crates/resize   fast_image_resize + linear.rs    → src/wasm/resize/
crates/quantize palette quantization (vendored exoquant) → src/wasm/quantize/
crates/ops      crop/trim/rotate/flip/composite/blur/sharpen/grayscale/ICC (moxcms) → src/wasm/ops/
crates/svg      SVG → RGBA rasterizer (resvg 0.51) → src/wasm/svg/
src/*.ts        public API (subpath per codec/ops/svg/pipeline), loader, types
scripts/        build-wasm.mjs, check-size.mjs, copy-assets.mjs
tests/          node.spec.ts (Vitest), browser.spec.ts (Playwright), fixtures/ (incl. srgb.icc)
```

Generated artifacts (`src/wasm/`, `dist/`, `target/`) are git-ignored.

## Checks your change must pass

```sh
cargo fmt --all --check
cargo test --workspace --release
npm run build:wasm && npm run check:size
npm run typecheck && npm run typecheck:test
npm test
npm run test:browser            # at least chromium
npm run check:package           # publint + attw --profile esm-only
```

CI runs the same set on every push and pull request, plus the browser matrix
(Chromium, Firefox, WebKit). Size budgets live in `scripts/check-size.mjs`; if a change increases
a `.wasm` meaningfully, say so in the PR description and justify it.

## Adding or changing a codec

1. New crate under `crates/<name>` with `crate-type = ["cdylib", "rlib"]`, depending on
   `image-codecs-common`. Use permissive licenses only (MIT / Apache-2.0 / BSD / Zlib / IJG);
   GPL crates such as `imagequant` are not acceptable.
2. Export `check_dimensions(width, height, max_pixels)` and the encode function(s) with
   `#[wasm_bindgen]`, keeping a `*_native` function that returns `Result<_, String>` so the same
   code is unit-testable on the host target.
3. Add the crate to `ALL_CRATES` in `scripts/build-wasm.mjs` and a budget to
   `scripts/check-size.mjs`.
4. Add `src/<name>.ts` with the standalone function, encoder factory and worker codec descriptor,
   a subpath entry in `package.json` `exports`, and re-exports from `src/index.ts`.
5. Tests: Rust unit tests (magic bytes, validation, guard), Node tests (BufferSource load, error
   codes, descriptor contract), and browser coverage in `tests/fixtures/harness.js` +
   `tests/browser.spec.ts`.

## Code style

- Rust: `cargo fmt` defaults, comments explain *why*. `unsafe` is allowed only for wasm32 SIMD128 vector accesses inside `#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]` blocks, and every block needs a `// SAFETY:` comment proving the bounds — native builds compile the scalar fallbacks and contain no `unsafe` at all (see `SECURITY.md`).
- TypeScript: strict mode, ESM with `.js` specifiers in source, no runtime dependencies.
- Keep error codes stable (`CodecError.code`) — tests and consumers switch on them.
- Public API additions need a line in `README.md` and `CHANGELOG.md` under `## [Unreleased]`.

## Commits and pull requests

- Conventional commits: `feat:`, `fix:`, `docs:`, `chore:`, `refactor:`, `test:`, `ci:`.
- One logical change per PR; include what you ran to verify it.
- Update the CHANGELOG for user-visible changes. Do not bump the version yourself — maintainers
  do that in the release commit.
- Never commit secrets, `NPM_TOKEN`s or personal data. Generated `dist/` files are not committed.

## Releases

Maintainers: bump the version in `package.json` (and `Cargo.toml` workspace version), move the
CHANGELOG `Unreleased` section under the new version, push a `vX.Y.Z` tag, and `release.yml`
publishes to npm with `--provenance` and creates the GitHub release.

If the `NPM_TOKEN` secret is a 2FA-bypass token, npm only allows it to *stage* publishes
(`E_STAGE_REQUIRED`). `release.yml` handles that: it falls back to `npm stage publish --provenance`
and prints a notice; a maintainer then approves the staged version with 2FA on npmjs.com
(`npm stage list` → `npm stage approve <stage-id>`). Direct publish works after configuring
Trusted Publishing (GitHub OIDC) for the package on npm.

## Reporting security issues

Please follow [SECURITY.md](SECURITY.md) — do not open a public issue for vulnerabilities.

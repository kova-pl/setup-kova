<p><a href="https://github.com/kova-pl/kova"><img src="https://raw.githubusercontent.com/kova-pl/kova/main/assets/brand/kova-logo.svg" alt="Kova" width="44" /></a></p>

# setup-kova

> **Experimental:** Kova and its ecosystem packages are under active early development. APIs, syntax, tooling, and binary formats may change without notice and are not yet recommended for production use.

`kova-pl/setup-kova` is the official GitHub Action for installing, verifying, and caching prebuilt Kova toolchains from [`kova-pl/kova`](https://github.com/kova-pl/kova).

The action and CI run on Node.js 24. CI uses `actions/checkout@v7` and `actions/setup-node@v7`.

## Usage

```yaml
- uses: kova-pl/setup-kova@v0
  with:
    version: "0.4.3"
```

Use `version` for an exact release or a floating selector such as `latest`, `nightly`, or `0.4.x`. Use `channel` for `latest` or `nightly` instead of `version`. Checksums are verified before installation, and caching is enabled by default.

## Inputs

| Input | Description |
| --- | --- |
| `version` | Version selector. Defaults to `latest`. Cannot be combined with `channel`. |
| `channel` | Release channel: `latest` or `nightly`. Cannot be combined with `version`. |
| `cache` | Restore and save the verified toolchain cache. Defaults to `true`. |
| `token` | Optional GitHub token for release API requests. |

SDK releases install the complete `bin/`, `lib/`, `std/`, and `include/` layout.
The action adds `bin/` to `PATH`, so `kova build hello.kova` can find the bundled
runtime and standard library, and legacy `keelc` compatibility shims remain accessible when present in older archives.
Single-binary releases continue to put the executable on `PATH`.

The action exposes `version`, `target`, `digest`, and `cache-hit`. The paths below locate the installation.

| Output | Description |
| --- | --- |
| `kova-path` | Absolute path to the installed Kova executable, under `bin/` for SDK releases. |
| `keelc-path` | *(Legacy compatibility)* Absolute path to the bundled `keelc` shim executable, or an empty string when unavailable (omitted in `nightly` / v0.4.5+ SDKs). |
| `sdk-dir` | Absolute path to the installed toolchain root. |

## Release Verification

See [RELEASE_CHECKLIST.md](./RELEASE_CHECKLIST.md) for tag verification, post-release smoke testing, and rollback guidance.

## Governance & Licensing

Original Kova code and documentation are available under [Apache 2.0](./LICENSE-APACHE) or [MIT](./LICENSE-MIT) at your option (`Apache-2.0 OR MIT`). See [LICENSE](./LICENSE).
See the [governance](https://github.com/kova-pl/.github/blob/main/GOVERNANCE.md), [contribution guide](https://github.com/kova-pl/.github/blob/main/CONTRIBUTING.md), [AI policy](https://github.com/kova-pl/.github/blob/main/AI_POLICY.md), and [trademark and brand artwork policy](https://github.com/kova-pl/.github/blob/main/TRADEMARK.md).

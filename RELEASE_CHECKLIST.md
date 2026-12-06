# Release checklist

Use this checklist to publish `kova-pl/setup-kova` and verify a toolchain released from `kova-pl/kova`.

> **Read-only tag policy:** Do not mutate remote tags. Never create, move, delete, or force-push a remote tag. If a tag is wrong, stop and fix the release process.

## 1. Prepare

- [ ] Run `node --test test/*.test.mjs` on every supported runner; all tests must pass.
- [ ] Record the release commit:

  ```sh
  RELEASE_SHA="$(git rev-parse HEAD)"
  ```

- [ ] Record the previous known-good commit for rollback. The baseline recorded for this release candidate is `55daf50fb1c4b5aeb43b3c1f140603cf1aeb6cf3`.

## 2. Verify the `v0.4.3` and `v0` tags

- [ ] `v0.4.3` is the exact release tag.
- [ ] `v0` is the moving major alias and points to the newest compatible `0.x` release. For this release, both tags must resolve to `RELEASE_SHA`.
- [ ] Fetch tags and dereference annotated tags before comparing:

  ```sh
  git fetch --tags --force origin
  test "$(git rev-parse 'v0.4.3^{commit}')" = "$RELEASE_SHA"
  test "$(git rev-parse 'v0^{commit}')" = "$RELEASE_SHA"
  ```

- [ ] If either check fails, stop. Do not retarget or delete a remote tag.

## 3. Smoke the published toolchain

- [ ] Dispatch the `CI` workflow (`workflow_dispatch`) in `.github/workflows/ci.yml` with `toolchain_tag` set to the exact upstream `kova-pl/kova` release tag.
- [ ] For an exact release:

  ```sh
  gh workflow run ci.yml --repo kova-pl/setup-kova --ref v0.4.3 -f toolchain_tag=v0.4.3
  ```

- [ ] If the upstream tag uses a prefix, pass the complete tag, for example `toolchain_tag=release/v0.4.3`.
- [ ] Confirm the smoke job uses the public action `uses` / `with` interface, downloads from `kova-pl/kova`, verifies the checksum, and confirms the `version`, `target`, and `kova-path` outputs.
- [ ] Invoke the installed `kova` binary and confirm its reported version matches the requested tag.
- [ ] Record the successful run URL in the release ticket.

## 4. Roll back by pinning, not retagging

If the release fails or a regression is found:

- [ ] Change consumer workflows from `kova-pl/setup-kova@v0` or another tag to the previous known-good commit:

  ```yaml
  - uses: kova-pl/setup-kova@55daf50fb1c4b5aeb43b3c1f140603cf1aeb6cf3
  ```

- [ ] Verify the pinned commit contains the expected action metadata and passes the offline tests.
- [ ] Ship the fix in a new patch release and update tags through the normal release process. Do not move, delete, or force-push existing tags.

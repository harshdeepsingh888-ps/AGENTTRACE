# Releasing

Two packages are published to npm:
- `@agenttrace/sdk`;
- `@agenttrace/cli`.

The server, the web UI and the examples are private and ship from this repository only.

Nothing below runs by itself. Every step is a command a maintainer runs by hand.

## Before the first release

- **The `@agenttrace` scope.**
  - The npm organization `agenttrace` must exist, and the account that publishes must own it. Check at https://www.npmjs.com/org/agenttrace.
  - If someone else owns it, rename both packages before publishing. For example, use `agenttrace-sdk` and `agenttrace-cli`, or a scope you own.
  - A rename touches:
    - the `name` fields;
    - every import of `@agenttrace/sdk` and `@agenttrace/sdk/testing` in the docs, the examples and the tests;
    - the examples' `tsconfig.json` paths;
    - `scripts/pack-test.mjs`.
- **Two-factor authentication.** Turn on 2FA for publishing on the npm account. `npm publish` then asks for a one-time code.

## Each release

1. **Choose the version.**
   - Both packages move together.
   - Set `version` in `packages/sdk/package.json` and `packages/cli/package.json`.
   - Set `SDK_VERSION` in `packages/sdk/src/version.ts`; a test checks that it matches.
   - Set the examples' `@agenttrace/sdk` dependency.
   - Then run `npm install` at the root, so that `package-lock.json` follows.
2. **Update the changelog.** Rename the top section of `CHANGELOG.md` from "(not yet published)" to the release date.
3. **Check everything** on a clean checkout of `master`, with a disposable PostgreSQL database in `TEST_DATABASE_URL`:

   ```bash
   npm ci
   npm run typecheck
   npm run build
   npm test
   npm run test:pack
   npm run test:e2e
   ```

   `test:pack` packs both packages, installs the tarballs in an empty project, and checks:
   - ESM and CommonJS imports of `@agenttrace/sdk` and `@agenttrace/sdk/testing`;
   - the types under `nodenext` and `bundler` resolution;
   - that the `agenttrace` bin runs.

4. **Look at what will be published:**

   ```bash
   npm pack --dry-run -w @agenttrace/sdk
   npm pack --dry-run -w @agenttrace/cli
   ```

   Each tarball holds only `dist/`, `README.md`, `LICENSE` and `package.json`.
5. **Publish.** Each package has `publishConfig.access` set to `public`, so the scoped packages publish publicly:

   ```bash
   npm publish -w @agenttrace/sdk
   npm publish -w @agenttrace/cli
   ```

6. **Tag the release** and push the tag:

   ```bash
   git tag -a v0.2.0 -m "v0.2.0"
   git push origin v0.2.0
   ```

7. **Create a GitHub release** from the tag, with the changelog section as its notes.

## Not automatic

None of these happen on their own:
- No workflow publishes to npm. CI builds, tests and packs, but never publishes.
- Nothing bumps versions, writes the changelog or creates tags.
- Nothing creates GitHub releases.
- No provenance attestation (`npm publish --provenance`). It needs publishing from GitHub Actions with `id-token: write`, which this repository does not do yet.
- Nothing deprecates or unpublishes a bad release. Use `npm deprecate`; unpublishing is limited by npm's policy.
- The server and the web UI get no Docker image or other artifact.

# Releasing

Two packages are published to npm:
- `@agenttrace/sdk`;
- `@agenttrace/cli`.

The server, the web UI and the examples are private and ship from this repository only.

A tag `v*` pushed to GitHub publishes both, from [`.github/workflows/release.yml`](../.github/workflows/release.yml), with npm trusted publishing:
- GitHub's OIDC token proves which workflow is publishing, so no npm token is stored anywhere;
- npm adds a provenance attestation, linking each version to the commit and the workflow run that built it;
- the publish job runs in the GitHub environment `npm`, so it waits for a required reviewer to approve it after the checks pass.

Every pull request also runs `npm publish --dry-run` for both packages (the `publish-dry-run` job in `ci.yml`).

## One-time setup (manual)

These steps are yours to do once, on npmjs.com and on your machine. Nothing in the repository can do them.

1. **Create the `agenttrace` npm organization.**
   - At https://www.npmjs.com/org/create, create the organization `agenttrace` (the free plan publishes public packages). Its scope is `@agenttrace`.
   - **The scope is taken** (checked 2026-12-15): `@agenttrace/sdk` and `@agenttrace/cli` on npm belong to another project, https://github.com/agenttrace/agenttrace.
   - So rename both packages before going further, unless that scope is yours. For example, use `agenttrace-sdk` and `agenttrace-cli`, or a scope you own. A rename touches:
     - the `name` fields;
     - every import of `@agenttrace/sdk` and `@agenttrace/sdk/testing` in the docs, the examples and the tests;
     - the examples' `tsconfig.json` paths;
     - `scripts/pack-test.mjs` and the two `-w` flags in `release.yml` and `ci.yml`.
   - Turn on two-factor authentication on your npm account.
2. **Create each package once, with a placeholder.** npm configures a trusted publisher per package, and a package must exist first. A placeholder version keeps `0.2.0` free for the workflow, so the first real release has provenance too. You need npm 11.5.1 or later (`npm install --global npm@11`). In an empty folder outside the repository:

   ```bash
   npm login
   npm init -y
   npm pkg set name=@agenttrace/sdk version=0.0.1-bootstrap.0 description="Placeholder before the first release"
   npm publish --access public --tag bootstrap
   npm pkg set name=@agenttrace/cli
   npm publish --access public --tag bootstrap
   ```

   The `bootstrap` dist-tag keeps the placeholder off `latest`. If npm's package settings let you add a trusted publisher for a name that does not exist yet, skip this step.
3. **Create the `npm` environment on GitHub.** In the repository, open **Settings → Environments → New environment**, name it `npm`, and set:
   - **Required reviewers:** yourself, and anyone else who may approve a release. Leave **Prevent self-review** off if you are the only reviewer, or nobody can approve your own tag.
   - **Deployment branches and tags:** **Selected branches and tags**, with a tag rule `v*`, so only a release tag can use it.

   Required reviewers need a public repository, or a GitHub plan that offers them for private ones. Without them, the environment still works, but the publish job starts without waiting.
4. **Configure the trusted publisher** on both packages. On npmjs.com, open the package, then **Settings → Trusted publishing → GitHub Actions**, and enter:

   | Field | Value |
   | --- | --- |
   | Organization or user | `harshdeepsingh888-ps` |
   | Repository | `AGENTTRACE` |
   | Workflow filename | `release.yml` |
   | Environment | `npm` |

   npm then accepts a publish only from that workflow running in that environment. Then, in the same settings, choose **Require two-factor authentication and disallow tokens**. The workflow does not need a token, and nobody else can publish with one.
5. **Mark the placeholders deprecated**, once the first real release is out:

   ```bash
   npm deprecate @agenttrace/sdk@0.0.1-bootstrap.0 "Placeholder; use 0.2.0 or later"
   npm deprecate @agenttrace/cli@0.0.1-bootstrap.0 "Placeholder; use 0.2.0 or later"
   ```

## Each release

1. **Choose the version.**
   - Both packages move together.
   - Set `version` in `packages/sdk/package.json` and `packages/cli/package.json`.
   - Set `SDK_VERSION` in `packages/sdk/src/version.ts`; a test checks that it matches.
   - Set the examples' `@agenttrace/sdk` dependency.
   - Then run `npm install` at the root, so that `package-lock.json` follows.
2. **Update the changelog.** In `CHANGELOG.md`, move the TypeScript SDK entries (and anything else this release ships) from `## [Unreleased]` into a new `## [<version>] - <YYYY-MM-DD>` section below it, as [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) does.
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
5. **Merge to `master`**, with the version and the changelog in the pull request.
6. **Push a tag** on that merge commit. This is what publishes:

   ```bash
   git tag -a v0.2.0 -m "v0.2.0"
   git push origin v0.2.0
   ```

   The Release workflow checks that the tag matches both packages' versions, and runs the typecheck, build, tests and pack test. Then its publish job waits in the `npm` environment: open the run under the repository's **Actions** tab, choose **Review deployments**, and approve it. It then publishes `@agenttrace/sdk` and `@agenttrace/cli` with provenance. To stop a release, reject it there instead. If it fails before publishing, fix the problem, delete the tag (`git push origin :refs/tags/v0.2.0` and `git tag -d v0.2.0`), and tag again.
7. **Create a GitHub release** from the tag, with the changelog section as its notes.

## Not automatic

None of these happen on their own:
- Nothing bumps versions, writes the changelog or creates tags.
- Nothing creates GitHub releases.
- Nothing deprecates or unpublishes a bad release. Use `npm deprecate`; unpublishing is limited by npm's policy.
- The server and the web UI get no Docker image or other artifact.

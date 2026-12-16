# Releasing

Two packages are published to npm:
- `@reincarn8/sdk`;
- `@reincarn8/cli`.

The server, the web UI and the examples are private and ship from this repository only.

A tag `v*` pushed to GitHub publishes both, from [`.github/workflows/release.yml`](../.github/workflows/release.yml), with npm trusted publishing:
- GitHub's OIDC token proves which workflow is publishing, so no npm token is stored anywhere;
- npm adds a provenance attestation, linking each version to the commit and the workflow run that built it;
- the publish job runs in the GitHub environment `npm`, so it waits for a required reviewer to approve it after the checks pass.

Every pull request also runs `npm publish --dry-run` for both packages (the `publish-dry-run` job in `ci.yml`).

## One-time setup (manual)

These steps are yours to do once, on npmjs.com and on your machine. Nothing in the repository can do them.

1. **Create the `reincarn8` npm organization.**
   - At https://www.npmjs.com/org/create, create the organization `reincarn8` (the free plan publishes public packages). Its scope is `@reincarn8`.
   - Turn on two-factor authentication on your npm account.
2. **Create each package once, with a placeholder.** npm configures a trusted publisher per package, and a package must exist first. A placeholder version keeps `0.2.0` free for the workflow, so the first real release has provenance too. You need npm 11.5.1 or later (`npm install --global npm@11`) and Node.js 22.14 or later. In an empty folder outside the repository:

   ```bash
   npm login
   npm init -y
   npm pkg set name=@reincarn8/sdk version=0.0.1-bootstrap.0 description="Placeholder before the first release"
   npm publish --access public --tag bootstrap
   npm pkg set name=@reincarn8/cli
   npm publish --access public --tag bootstrap
   ```

   The `bootstrap` dist-tag keeps the placeholder off `latest`.
3. **Reserve the name `reincarn8`**, from your own npm account, not from the workflow. Without it, `npx reincarn8` in a project that does not have `@reincarn8/cli` would run whatever package someone else published under that name. In another empty folder outside the repository, create three files.

   `package.json`:

   ```json
   {
     "name": "reincarn8",
     "version": "0.0.1",
     "description": "Placeholder: the Reincarn8 command line is @reincarn8/cli",
     "license": "MIT",
     "repository": {
       "type": "git",
       "url": "git+https://github.com/harshdeepsingh888-ps/reincarn8.git"
     },
     "bin": { "reincarn8": "index.js" }
   }
   ```

   `index.js`:

   ```js
   #!/usr/bin/env node
   console.error("The Reincarn8 command line is @reincarn8/cli. Install it in your project, then run this again:");
   console.error("  npm install --save-dev @reincarn8/cli");
   process.exit(1);
   ```

   `README.md`:

   ```markdown
   # reincarn8

   This package is a placeholder. The Reincarn8 command line is
   [@reincarn8/cli](https://www.npmjs.com/package/@reincarn8/cli):

       npm install --save-dev @reincarn8/cli
   ```

   Then publish it:

   ```bash
   npm publish --access public
   ```
4. **Create the `npm` environment on GitHub.** In the repository, open **Settings → Environments → New environment**, name it `npm`, and set:
   - **Required reviewers:** yourself, and anyone else who may approve a release. Leave **Prevent self-review** off if you are the only reviewer, or nobody can approve your own tag.
   - **Deployment branches and tags:** **Selected branches and tags**, with a tag rule `v*`, so only a release tag can use it.

   Required reviewers need a public repository, or a GitHub plan that offers them for private ones. Without them, the environment still works, but the publish job starts without waiting.
5. **Configure the trusted publisher** on both packages, last, and **only when you are ready to push the release tag within 2 days**. npm expires a new trusted publisher that has not published successfully within 2 days. If that happens, delete it and add it again with the same values, then release within 2 days ([npm docs](https://docs.npmjs.com/trusted-publishers)). Once the first publish has worked, it stays.

   On npmjs.com, open the package, then **Settings → Trusted publishing → GitHub Actions**, and enter:

   | Field | Value |
   | --- | --- |
   | Organization or user | `harshdeepsingh888-ps` |
   | Repository | the repository's current name on GitHub (today `reincarn8`); npm compares it with the one that runs the workflow |
   | Workflow filename | `release.yml` |
   | Environment name | `npm` |
   | Allowed actions | tick **`npm publish`** |

   By default a new trusted publisher may only run `npm stage publish`, and the workflow's `npm publish` would be refused. npm does not check these values when you save them: a mistake shows up only when the workflow publishes. A saved publisher cannot be edited, so to correct one, delete it and add it again.

   npm then accepts a publish only from that workflow running in that environment. Then, in the same settings, choose **Require two-factor authentication and disallow tokens**. The workflow does not need a token, and nobody else can publish with one.

## Each release

1. **Choose the version.**
   - Both packages move together.
   - Set `version` in `packages/sdk/package.json` and `packages/cli/package.json`.
   - Set `SDK_VERSION` in `packages/sdk/src/version.ts`; a test checks that it matches.
   - Set the examples' `@reincarn8/sdk` dependency.
   - Then run `npm install` at the root, so that `package-lock.json` follows.
2. **Update the changelog.** In `CHANGELOG.md`, move the TypeScript SDK entries (and anything else this release ships) from `## [Unreleased]` into a new `## [<version>] - <YYYY-MM-DD>` section below it, as [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) does.
3. **Update the READMEs.** They say that the packages are not on npm yet. Remove that note from `packages/sdk/README.md` and `packages/cli/README.md`, which are published with the packages, and from the root `README.md`. The workflow stops if either package still has it.
4. **Check everything** on a clean checkout of `master`, with a disposable PostgreSQL database in `TEST_DATABASE_URL`:

   ```bash
   npm ci
   npm run typecheck
   npm run build
   npm test
   npm run test:pack
   npm run test:e2e
   ```

   `test:pack` packs both packages, installs the tarballs in an empty project, and checks:
   - ESM and CommonJS imports of `@reincarn8/sdk` and `@reincarn8/sdk/testing`;
   - the types under `nodenext` and `bundler` resolution;
   - that the `reincarn8` bin runs.

5. **Look at what will be published:**

   ```bash
   npm pack --dry-run -w @reincarn8/sdk
   npm pack --dry-run -w @reincarn8/cli
   ```

   Each tarball holds only `dist/`, `README.md`, `LICENSE` and `package.json`, and the CLI's also `bin/`.
6. **Merge to `master`**, with the version, the changelog and the READMEs in the pull request.
7. **Push a tag** on that merge commit. This is what publishes:

   ```bash
   git tag -a v0.2.0 -m "v0.2.0"
   git push origin v0.2.0
   ```

   The Release workflow checks that the tag matches both packages' versions, and runs the typecheck, build, tests and pack test. Then its publish job waits in the `npm` environment: open the run under the repository's **Actions** tab, choose **Review deployments**, and approve it. It then publishes `@reincarn8/sdk` and `@reincarn8/cli` with provenance. To stop a release, reject it there instead. If it fails before publishing, fix the problem, delete the tag (`git push origin :refs/tags/v0.2.0` and `git tag -d v0.2.0`), and tag again. If the SDK was published and the CLI was not, choose **Re-run failed jobs** on the same run instead: it skips the package that npm already has. Do not move the tag then, because npm never takes the same version twice.
8. **Create a GitHub release** from the tag, with the changelog section as its notes.
9. **After the first release only**, mark the placeholders deprecated:

   ```bash
   npm deprecate @reincarn8/sdk@0.0.1-bootstrap.0 "Placeholder; use 0.2.0 or later"
   npm deprecate @reincarn8/cli@0.0.1-bootstrap.0 "Placeholder; use 0.2.0 or later"
   ```

## Not automatic

None of these happen on their own:
- Nothing bumps versions, writes the changelog or creates tags.
- Nothing creates GitHub releases.
- Nothing deprecates or unpublishes a bad release. Use `npm deprecate`; unpublishing is limited by npm's policy.
- The server and the web UI get no Docker image or other artifact.

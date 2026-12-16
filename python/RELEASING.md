# Releasing the Python SDK

`.github/workflows/release-python.yml` publishes the package when a tag `python-v<version>` is pushed:
1. it builds once and checks the distributions;
2. it smoke-tests the built wheel on Python 3.10 and 3.14, and runs the test suite;
3. it publishes to **TestPyPI**, then to **PyPI**.

It uses PyPI's trusted publishing, so there are no API tokens anywhere: no repository secrets and no `~/.pypirc`.

Each publish job waits for your approval in its GitHub environment. On pull requests that touch `python/**`, the
same workflow runs the build, `twine check --strict` and the wheel smoke test, and publishes nothing.

**Names used below.** The package name and version come from `python/pyproject.toml` (`[project] name` and
`version`). Nothing in the workflow names the package, so a rename only changes `pyproject.toml`. Below:
- `<name>` is that name (today `reincarn8`);
- `<owner>/<repo>` is this GitHub repository (today `harshdeepsingh888-ps/reincarn8`).

## One-time setup (by hand)

Do these once, before the first release, and again only if the package or the repository is renamed.

### 1. PyPI and TestPyPI accounts

1. Create an account on [pypi.org](https://pypi.org/account/register/), and a separate one on
   [test.pypi.org](https://test.pypi.org/account/register/). They are independent sites with separate accounts.
2. Verify the email address on both.
3. Turn on two-factor authentication on both (Account settings → Two factor authentication). Use an authenticator
   app or a security key, and save the recovery codes. PyPI requires 2FA to publish.
4. Check that `<name>` is free on both sites (`https://pypi.org/project/<name>/` should return 404). If it is taken,
   change `name` in `python/pyproject.toml` first.

### 2. Pending trusted publishers

A *pending* publisher lets the first upload create the project, so nothing is uploaded by hand.

On **PyPI**, go to [Your account → Publishing](https://pypi.org/manage/account/publishing/) and fill in
"Add a new pending publisher" → GitHub:

| Field | Value |
| --- | --- |
| PyPI Project Name | `<name>` |
| Owner | `<owner>` (today `harshdeepsingh888-ps`) |
| Repository name | `<repo>` (today `reincarn8`) |
| Workflow name | `release-python.yml` |
| Environment name | `pypi` |

On **TestPyPI**, do the same at [test.pypi.org → Publishing](https://test.pypi.org/manage/account/publishing/),
with the same values but **Environment name `testpypi`**.

A pending publisher expires after 30 days if nothing was published with it, and PyPI emails you 5 days before
([PyPI's source](https://github.com/pypi/warehouse/blob/main/warehouse/oidc/tasks.py)). If it expired, add it again. It does
not reserve the name either: if someone else registers `<name>` first, it stops working
([PyPI docs](https://docs.pypi.org/trusted-publishers/creating-a-project-through-oidc/)).

Once a project exists, it is listed under "Your projects". From then on, manage its publisher there
(Manage → Publishing).

### 3. GitHub environments

In the repository, go to **Settings → Environments → New environment** and create two:

| Environment | Required reviewers | Deployment branches and tags |
| --- | --- | --- |
| `testpypi` | yourself | Selected: add a **tag** rule `python-v*` |
| `pypi` | yourself | Selected: add a **tag** rule `python-v*` |

For each, also tick "Prevent self-review" only if someone else approves releases. Leave it off when you are the only
reviewer, or you cannot approve your own release.

Add no secrets: trusted publishing needs none. The environment names must match the pending publishers exactly,
because PyPI checks the environment in the OIDC token.

### 4. Optional: protect the tags

Under **Settings → Rules → Rulesets → New tag ruleset**, target `python-v*`, restrict creation, update and
deletion to yourself, and block force pushes. Then only you can start a release.

## Each release

1. **Pick the version.** It follows [Semantic Versioning](https://semver.org); while the major version is 0, a minor
   bump may break the API.
2. **Bump it** in a pull request:
   - `version` in `python/pyproject.toml`;
   - `SDK_VERSION` in `python/src/<module>/_version.py`. It is sent in the User-Agent, and the tests check it;
     update `tests/test_exporter.py` if it asserts the string. `tests/test_packaging.py` fails while the two differ.
   
   In `python/README.md`, replace the "not on PyPI yet" install instructions with `pip install <name>`. The README is
   published with the package, and the workflow stops if it still says so.

   In `CHANGELOG.md`, move the Python SDK entries from `## [Unreleased]` into a new
   `## [python-v<version>] - <YYYY-MM-DD>` section below it.
3. **Wait for the pull request's checks:** "Python SDK" (tests on 3.10–3.14 and Windows, plus the end-to-end test)
   and "Release Python SDK" (build, `twine check --strict`, and the wheel smoke test on 3.10 and 3.14). Merge it.
4. **Tag the merge commit** on master and push the tag. The tag must be exactly `python-v` + the version in
   `pyproject.toml`, or the workflow stops before building:

   ```sh
   git switch master && git pull
   git tag -a python-v0.1.0 -m "Python SDK 0.1.0"
   git push origin python-v0.1.0
   ```

5. **Approve TestPyPI.** In the "Release Python SDK" run, after build and smoke pass, the TestPyPI job waits for
   approval: Review deployments → `testpypi` → Approve.
6. **Try the TestPyPI package** in a clean venv. The extra index lets pip find dependencies on the real PyPI (the
   SDK has none, but the dev extras do):

   ```sh
   python -m venv /tmp/try && /tmp/try/bin/python -m pip install \
     --index-url https://test.pypi.org/simple/ --extra-index-url https://pypi.org/simple/ <name>==<version>
   /tmp/try/bin/python -c "import <module>; print(<module>.SDK_VERSION)"
   ```

   On Windows, the interpreter is `\try\Scripts\python.exe`.
7. **Approve PyPI:** Review deployments → `pypi` → Approve. The job links to `https://pypi.org/project/<name>/<version>/`.
8. **Create a GitHub release** from the tag, with the changelog entry as notes (optional).

### If something fails

- **The tag does not match the version.** Delete the tag (`git push --delete origin python-v<version>` and
  `git tag -d python-v<version>`), fix the version or the tag, and tag again.
- **TestPyPI or PyPI rejected the upload.** Fix the cause and choose **Re-run failed jobs** on the same run, also when
  PyPI fails after TestPyPI worked. It uploads the files that were already built: the TestPyPI step skips those that are
  already there, and PyPI accepts an identical file again. Do not move the tag: a new build could differ, and PyPI
  refuses a different file under the same name.
- **A version is broken after publishing.** A version number can never be reused on PyPI, not even after deleting
  it. Yank it on PyPI (Manage → Releases → Options → Yank) and release the next patch version.
- **The trusted publisher was not found.** The owner, repository, workflow file name (`release-python.yml`) or
  environment name on PyPI does not match. Renaming the repository or the workflow file means updating the publisher.

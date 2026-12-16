"""Checks the built distributions in a folder, then smoke-tests the wheel in a fresh virtual environment.

    python scripts/check_dist.py dist

Nothing here names the package: the distribution name and version come from the wheel's own
metadata (which the build took from pyproject.toml), and the import name from the wheel's
top-level package. Runs on Python 3.10 and later, with the standard library only.

Checks:
- exactly one wheel and one sdist, both with the same name and version;
- the wheel has the package's py.typed and no tests, fixtures or conftest;
- the wheel's metadata has a Markdown long description and an SPDX license expression;
- the sdist has LICENSE and PKG-INFO;
- the wheel installs (not editable) into a new venv, and a script run there, outside this folder,
  imports the package from that venv, records a trace with obs.record (no server) and replays the
  cassette offline, then runs it as a cassette test.
"""

from __future__ import annotations

import subprocess
import sys
import tarfile
import tempfile
import zipfile
from email.parser import Parser
from pathlib import Path, PurePosixPath

SMOKE = r'''
import importlib, json, pathlib, sys

name = sys.argv[1]
package = importlib.import_module(name)
location = pathlib.Path(package.__file__).resolve()
assert "site-packages" in location.parts, f"imported from {location}, not from the installed wheel"
assert (location.parent / "py.typed").is_file(), "py.typed is not installed"

obs = package.Obsyra(enabled=False, logger=lambda problem: None)  # nothing is sent anywhere
calls = []

@obs.span(kind="tool")
def lookup(city):
    calls.append(city)
    return {"city": city, "temperature_c": 14}

@obs.trace("smoke")
def agent(city):
    return lookup(city)["temperature_c"]

recorded = obs.record(lambda: agent("Oslo"))
assert recorded.outcome.unwrap() == 14 and calls == ["Oslo"]
assert [span["name"] for span in recorded.cassette["spans"]] == ["smoke", "lookup"]

cassette = json.loads(json.dumps(recorded.cassette))  # as it would come back from a file
replayed = obs.replay(lambda: agent("Oslo"), cassette=cassette)
assert replayed.outcome.unwrap() == 14, replayed.outcome
assert replayed.divergences == [], replayed.divergences
assert calls == ["Oslo"], "the tool ran again: the replay was not served from the cassette"
assert replayed.calls["cached"] == 1, replayed.calls

testing = importlib.import_module(name + ".testing")
path = pathlib.Path("smoke.cassette.json")
path.write_text(json.dumps(cassette), encoding="utf-8")
run = testing.cassette_test(lambda: agent("Oslo"), str(path), obsyra=obs, record="none")
assert run.value == 14 and calls == ["Oslo"]
print(f"smoke test passed: {name} from {location.parent}")
'''


def fail(message: str) -> None:
    print(f"check_dist: {message}", file=sys.stderr)
    sys.exit(1)


def only(paths: list[Path], kind: str) -> Path:
    if len(paths) != 1:
        fail(f"expected one {kind}, found {[path.name for path in paths]}")
    return paths[0]


def check_wheel(wheel: Path) -> tuple[str, str, list[str]]:
    with zipfile.ZipFile(wheel) as archive:
        names = archive.namelist()
        metadata_path = next((n for n in names if n.endswith(".dist-info/METADATA")), None)
        if metadata_path is None:
            fail(f"{wheel.name} has no METADATA")
        metadata = Parser().parsestr(archive.read(metadata_path).decode("utf-8"))
    packages = sorted({PurePosixPath(n).parts[0] for n in names if PurePosixPath(n).name == "__init__.py"
                       and len(PurePosixPath(n).parts) == 2})
    if not packages:
        fail(f"{wheel.name} has no top-level package")
    for package in packages:
        if f"{package}/py.typed" not in names:
            fail(f"{wheel.name} has no {package}/py.typed")
    stray = [n for n in names if {"tests", "test", "fixtures"} & set(PurePosixPath(n).parts[:-1])
             or PurePosixPath(n).name == "conftest.py"]
    if stray:
        fail(f"{wheel.name} contains tests or fixtures: {stray}")
    if metadata.get("Description-Content-Type") != "text/markdown":
        fail(f"long description is {metadata.get('Description-Content-Type')!r}, not text/markdown")
    if not metadata.get("License-Expression"):
        fail("no License-Expression in the wheel metadata")
    return metadata["Name"], metadata["Version"], packages


def check_sdist(sdist: Path, name: str, version: str) -> None:
    with tarfile.open(sdist) as archive:
        members = archive.getnames()
    roots = {PurePosixPath(m).parts[0] for m in members}
    if len(roots) != 1:
        fail(f"{sdist.name} has more than one top-level folder: {sorted(roots)}")
    root = roots.pop()
    for required in ("LICENSE", "PKG-INFO", "pyproject.toml"):
        if f"{root}/{required}" not in members:
            fail(f"{sdist.name} has no {required}")
    normalized = name.replace("-", "_").replace(".", "_").lower()
    if root.lower() != f"{normalized}-{version}":
        fail(f"{sdist.name} is {root}, not {name} {version}")


def smoke(wheel: Path, packages: list[str]) -> None:
    with tempfile.TemporaryDirectory(prefix="wheel-smoke-") as scratch:
        env_dir = Path(scratch) / "venv"
        # The base interpreter makes the venv: run from inside another venv, Python 3.10's ensurepip
        # fails in a venv made by the venv's own interpreter ("No module named 'encodings'").
        base = getattr(sys, "_base_executable", None) or sys.executable
        subprocess.run([base, "-m", "venv", str(env_dir)], check=True)
        python = env_dir / ("Scripts/python.exe" if sys.platform == "win32" else "bin/python")
        subprocess.run([str(python), "-m", "pip", "install", "--quiet", "--disable-pip-version-check",
                        str(wheel.resolve())], check=True)
        work = Path(scratch) / "work"
        work.mkdir()
        for package in packages:
            # -I: neither this folder nor PYTHON* variables can put a source checkout on the path.
            subprocess.run([str(python), "-I", "-c", SMOKE, package], cwd=work, check=True)


def main() -> None:
    if len(sys.argv) != 2:
        fail("usage: check_dist.py DIST_DIR")
    dist = Path(sys.argv[1])
    wheel = only(sorted(dist.glob("*.whl")), "wheel")
    sdist = only(sorted(dist.glob("*.tar.gz")), "sdist")
    name, version, packages = check_wheel(wheel)
    check_sdist(sdist, name, version)
    # Flushed: the smoke test's subprocesses write to the same stdout, which is buffered when piped.
    print(f"distributions look right: {name} {version} ({wheel.name}, {sdist.name})", flush=True)
    smoke(wheel, packages)


if __name__ == "__main__":
    main()

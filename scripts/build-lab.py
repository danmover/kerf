"""Build a portable Kerf Lab for Windows x64. Python 3.10+, npm ci, no signing or publishing."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import urllib.request
import zipfile

ROOT = Path(__file__).resolve().parents[1]
os.chdir(ROOT)
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--electron", type=Path, help="Existing Windows x64 Electron zip")
parser.add_argument("--package-only", action="store_true", help="Use a previously built Lab dist/")
parser.add_argument("--out", type=Path, default=Path("release/Kerf-Lab-Windows-x64.zip"))
args = parser.parse_args()
environment = dict(os.environ, VITE_KERF_LAB="1", GOMAXPROCS="3", GOMEMLIMIT="600MiB")
if environment.get("KERF_ACCESS_SERVER") or environment.get("KERF_ACCESS_TEST_PUBLIC_KEY"):
    raise SystemExit("Local Lab builds do not use a sign-in server or test key.")
if not args.package_only:
    subprocess.run(["node", "node_modules/typescript/bin/tsc"], env=environment, check=True)
    subprocess.run(["node", "--max-old-space-size=3760", "node_modules/vite/bin/vite.js", "build"], env=environment, check=True)
if not Path("dist/kerf-lab.json").exists():
    raise SystemExit("Build the Lab variant first.")
subprocess.run(["node", "scripts/build-desktop.mjs"], env=environment, check=True)
app = Path(".desktop/app")
assert json.loads((app / "package.json").read_text())["productName"] == "Kerf Lab"
runtime = Path("node_modules/electron")
version = json.loads((runtime / "package.json").read_text())["version"]
filename = f"electron-v{version}-win32-x64.zip"
expected = json.loads((runtime / "checksums.json").read_text())[filename]
args.out.parent.mkdir(parents=True, exist_ok=True)
with tempfile.TemporaryDirectory() as temp:
    archive = args.electron or Path(temp) / filename
    if args.electron is None:
        urllib.request.urlretrieve(f"https://github.com/electron/electron/releases/download/v{version}/{filename}", archive)
    if hashlib.sha256(archive.read_bytes()).hexdigest() != expected:
        raise SystemExit("Electron download did not match its pinned checksum.")
    target = args.out.with_suffix(".part")
    with zipfile.ZipFile(archive) as src, zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED, compresslevel=5) as dst:
        for info in src.infolist():
            name = info.filename
            if info.is_dir() or name == "resources/default_app.asar":
                continue
            if name.startswith("locales/") and name not in ("locales/en-GB.pak", "locales/en-US.pak"):
                continue
            if name == "electron.exe":
                name = "Kerf Lab.exe"
            with src.open(info) as input_stream, dst.open(name, "w") as output:
                shutil.copyfileobj(input_stream, output, 1024 * 1024)
        for path in sorted(app.rglob("*")):
            if path.is_file():
                dst.write(path, "resources/app/" + path.relative_to(app).as_posix())
        dst.write("docs/performance-lab.md", "START HERE.txt")
        dst.write("docs/qr-license.txt", "QR-LICENSE.txt")
    with zipfile.ZipFile(target) as z:
        assert z.testzip() is None
        assert z.read("Kerf Lab.exe")[:2] == b"MZ"
        assert "resources/app/gate-preload.cjs" not in z.namelist()
        assert b"persist:local-lab" in z.read("resources/app/main.cjs")
        for name in ("main.cjs", "preload.cjs", "web/index.html", "web/kerf-lab.json"):
            assert z.getinfo("resources/app/" + name).file_size > 0
    os.replace(target, args.out)
print(hashlib.sha256(args.out.read_bytes()).hexdigest(), args.out)

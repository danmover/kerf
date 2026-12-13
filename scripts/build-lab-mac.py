"""Package a universal, ad-hoc signed Kerf Lab.app on a Unix host with unzip and rcodesign."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import plistlib
import shutil
import stat
import struct
import subprocess
import tempfile
import urllib.request
import zipfile

ROOT = Path(__file__).resolve().parents[1]
STAGE = ROOT / ".desktop/app"
X64, ARM64 = 0x01000007, 0x0100000C
THIN = bytes.fromhex("cffaedfe")
FAT = bytes.fromhex("cafebabe")
ALIGNMENT = 1 << 14


def sha256(path):
    h = hashlib.sha256()
    with path.open("rb") as src:
        for chunk in iter(lambda: src.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def runtime(directory, arch):
    electron = Path("node_modules/electron")
    version = json.loads((electron / "package.json").read_bytes())["version"]
    name = f"electron-v{version}-darwin-{arch}.zip"
    expected = json.loads((electron / "checksums.json").read_bytes())[name]
    archive = directory / name
    if not archive.exists():
        directory.mkdir(parents=True, exist_ok=True)
        urllib.request.urlretrieve(f"https://github.com/electron/electron/releases/download/v{version}/{name}", archive)
    if sha256(archive) != expected:
        raise ValueError(f"{name} does not match the pinned Electron checksum")
    return archive


def cpu(src, expected):
    magic, arch, subtype = struct.unpack("<4sII", src.read(12))
    src.seek(0)
    if magic != THIN or arch != expected:
        raise ValueError("Unexpected differences between Electron runtimes")
    return arch, subtype


def merge_binary(path, arm, info):
    """FAT_MAGIC with two 16 KiB aligned slices. Preserve both original load-command tables."""
    target = path.with_name(path.name + ".fat")
    xsize = path.stat().st_size
    xoff = ALIGNMENT
    aoff = (xoff + xsize + ALIGNMENT - 1) & -ALIGNMENT
    with path.open("rb") as intel, arm.open(info) as apple, target.open("wb") as dst:
        dst.write(FAT + struct.pack(">I", 2))
        dst.write(struct.pack(">5I", *cpu(intel, X64), xoff, xsize, 14))
        dst.write(struct.pack(">5I", *cpu(apple, ARM64), aoff, info.file_size, 14))
        dst.seek(xoff)
        shutil.copyfileobj(intel, dst, 1024 * 1024)
        dst.seek(aoff)
        shutil.copyfileobj(apple, dst, 1024 * 1024)
    target.chmod(0o755)
    target.replace(path)


def combine(work, directory):
    x64 = runtime(directory, "x64")
    arm64 = runtime(directory, "arm64")
    # Native unzip preserves framework symlinks, unlike ZipFile.extractall.
    subprocess.run(["unzip", "-q", x64, "Electron.app/*", "-d", work], check=True)
    prefix = "Electron.app/Contents/Frameworks/Electron Framework.framework/Versions/A/Resources/v8_context_snapshot."
    count = 0
    with zipfile.ZipFile(x64) as intel, zipfile.ZipFile(arm64) as arm:
        def files(archive):
            return {i.filename for i in archive.infolist() if i.filename.startswith("Electron.app/") and not i.is_dir()}
        a, x = files(arm), files(intel)
        if a - x != {prefix + "arm64.bin"} or x - a != {prefix + "x86_64.bin"}:
            raise ValueError("Review the Apple Silicon and Intel runtime resources before merging")
        arm.extract(prefix + "arm64.bin", work)
        for name in sorted(a & x):
            info, orig = arm.getinfo(name), intel.getinfo(name)
            if (info.CRC, info.file_size) != (orig.CRC, orig.file_size):
                merge_binary(work / name, arm, info)
                count += 1
    if count != 13:
        raise ValueError(f"Expected 13 native binaries in this runtime, got {count}")
    return (work / "Electron.app").rename(work / "Kerf Lab.app")


def configure(app):
    resources = app / "Contents/Resources"
    (resources / "default_app.asar").unlink()
    shutil.copytree(STAGE, resources / "app")
    icon = (STAGE / "icon.png").read_bytes()
    assert struct.unpack_from(">II", icon, 16) == (512, 512)
    (resources / "electron.icns").write_bytes(struct.pack(">4sI4sI", b"icns", len(icon)+16, b"ic09", len(icon)+8) + icon)
    version = json.loads(Path("package.json").read_bytes())["version"]
    for bundle in [app, *sorted((app / "Contents/Frameworks").glob("Electron Helper*.app"))]:
        info = bundle / "Contents/Info.plist"
        data = plistlib.loads(info.read_bytes())
        old = data["CFBundleName"]
        name = old.replace("Electron", "Kerf Lab", 1)
        exe = bundle / "Contents/MacOS" / data.get("CFBundleExecutable", old)
        exe.rename(exe.with_name(name))
        suffix = ""
        if bundle == app:
            data["LSApplicationCategoryType"] = "public.app-category.graphics-design"
        else:
            kind = old.removeprefix("Electron Helper").strip(" ()").lower()
            suffix = ".helper" + ("." + kind if kind else "")
        data.update(CFBundleName=name, CFBundleDisplayName=name, CFBundleExecutable=name,
                    CFBundleIdentifier="app.kerf.lab" + suffix, CFBundleShortVersionString=version, CFBundleVersion=version)
        info.write_bytes(plistlib.dumps(data))
        if bundle != app:
            bundle.rename(bundle.with_name(name + ".app"))


def verify_slice(src, row, main_contents):
    """Check the embedded ad-hoc CodeDirectory hashes. This does not evaluate Gatekeeper policy."""
    arch, _, start, size, _ = row
    src.seek(start)
    assert src.read(8) == THIN + struct.pack("<I", arch)
    src.seek(start+16)
    commands, = struct.unpack("<I", src.read(4))
    src.seek(start+32)
    for _ in range(commands):
        cmd, length = struct.unpack("<2I", src.read(8))
        if cmd == 0x1d:  # LC_CODE_SIGNATURE
            location, n = struct.unpack("<2I", src.read(8))
            break
        src.seek(length-8, 1)
    else:
        raise ValueError("Missing code signature")
    assert location+n <= size
    src.seek(start + location)
    sig = src.read(n)
    magic, total, slots = struct.unpack_from(">3I", sig)
    assert magic == 0xfade0cc0 and total <= n
    entries = dict(struct.unpack_from(">II", sig, 12+8*j) for j in range(slots))
    directory = sig[entries[0]:]
    tag, _, _, flags, hashes, _, special, pages, limit, width, kind, _, shift = struct.unpack_from(">9I4B", directory)
    assert tag == 0xfade0c02 and flags & 2 and limit == location
    hasher = {1: hashlib.sha1, 2: hashlib.sha256, 3: hashlib.sha256, 4: hashlib.sha384}[kind]
    page = 1 << shift
    assert pages == (limit+page-1)//page
    src.seek(start)
    for j in range(pages):
        data = src.read(min(page, limit-page*j))
        at = hashes + width*j
        assert hasher(data).digest()[:width] == directory[at:at+width]
    if main_contents:
        for slot, name in [(1, "Info.plist"), (3, "_CodeSignature/CodeResources")]:
            at = hashes - width*slot
            data = (main_contents / name).read_bytes()
            assert special >= slot and hasher(data).digest()[:width] == directory[at:at+width]
    return pages


def verify(app):
    main = app / "Contents/MacOS/Kerf Lab"
    pages = count = 0
    for path in app.rglob("*"):
        if path.is_symlink():
            assert path.resolve(strict=True).is_relative_to(app.resolve())
        elif path.is_file():
            with path.open("rb") as src:
                magic = src.read(4)
                assert magic != THIN
                if magic == FAT:
                    assert struct.unpack(">I", src.read(4))[0] == 2
                    rows = [struct.unpack(">5I", src.read(20)) for _ in range(2)]
                    assert {row[0] for row in rows} == {X64, ARM64}
                    for row in rows:
                        pages += verify_slice(src, row, app / "Contents" if path == main else None)
                    count += 1
    assert count == 13 and os.access(main, os.X_OK)
    print(f"Verified {count} universal binaries, both architectures, {pages} signed pages")


def archive(app, output):
    output.parent.mkdir(parents=True, exist_ok=True)
    tmp = output.with_suffix(".part")
    with zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED, compresslevel=4) as dst:
        for path in sorted(app.rglob("*")):
            name = path.relative_to(app.parent).as_posix()
            if path.is_symlink():
                entry = zipfile.ZipInfo(name)
                entry.create_system = 3
                entry.external_attr = (stat.S_IFLNK | 0o777) << 16
                dst.writestr(entry, os.readlink(path))
            else:
                dst.write(path, name)
        guide = Path("docs/performance-lab.md").read_text(encoding="utf-8").splitlines()
        guide[0] = "# Kerf Lab for macOS 13 or later (Apple Silicon and Intel)"
        guide[2] = guide[2].replace("an unsigned test build", "an ad-hoc signed test build without Apple notarization")
        first = next(i for i, line in enumerate(guide) if line.startswith("1. Extract"))
        guide[first] = "1. Unzip the archive in Finder and open Kerf Lab.app. macOS may block this test build because it has no Developer ID."
        dst.writestr("START HERE.txt", "\n".join(guide) + "\n")
        dst.write("docs/qr-license.txt", "QR-LICENSE.txt")
    with zipfile.ZipFile(tmp) as check:
        assert check.testzip() is None
        assert check.getinfo("Kerf Lab.app/Contents/MacOS/Kerf Lab").external_attr >> 16 & 0o111
        assert check.getinfo("Kerf Lab.app/Contents/Resources/app/web/kerf-lab.json").file_size > 0
    tmp.replace(output)
    print(sha256(output), output)


def main():
    if not __debug__:
        raise SystemExit("Build with Python assertions enabled")
    os.chdir(ROOT)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--runtime-dir", type=Path, help="Directory for pinned Electron runtime zip files")
    parser.add_argument("--rcodesign", default="rcodesign", help="Path to the rcodesign binary")
    parser.add_argument("--package-only", action="store_true", help="Use the existing Lab dist/")
    parser.add_argument("--out", type=Path, default=Path("release/Kerf-Lab-Offline-macOS-Universal.zip"))
    args = parser.parse_args()
    env = dict(os.environ, VITE_KERF_LAB="1", GOMAXPROCS="3", GOMEMLIMIT="600MiB")
    if env.get("KERF_ACCESS_SERVER") or env.get("KERF_ACCESS_TEST_PUBLIC_KEY"):
        raise SystemExit("Local Lab builds do not use an access server or test key.")
    if not args.package_only:
        subprocess.run(["npm", "run", "build"], env=env, check=True)
    if not Path("dist/kerf-lab.json").exists():
        raise SystemExit("Build the Lab variant first.")
    subprocess.run(["node", "scripts/build-desktop.mjs"], env=env, check=True)
    assert json.loads((STAGE / "package.json").read_bytes())["productName"] == "Kerf Lab"
    assert b"persist:local-lab" in (STAGE / "main.cjs").read_bytes()
    assert not (STAGE / "gate-preload.cjs").exists()
    with tempfile.TemporaryDirectory() as work:
        app = combine(Path(work), args.runtime_dir or Path(work))
        configure(app)
        subprocess.run([args.rcodesign, "sign", "-C", "/dev/null", app], check=True)
        verify(app)
        archive(app, args.out)


if __name__ == "__main__":
    main()

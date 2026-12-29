import { shellQuote } from './lightning.js';

export const STUDIO_ROOT = '/teamspace/studios/this_studio';
export const MAX_FILE_BYTES = 256 * 1024;

// Runs on the Studio, using only Python's standard library. Paths and content
// are data in a JSON argv, never interpolated into Python or shell source.
export const FILE_SCRIPT = String.raw`
import os, sys, json, stat, hashlib, tempfile, fcntl, uuid, base64
from pathlib import Path

MAX = 262144
def fail(message, status=400):
    print(json.dumps({"error": message, "status": status}))
    sys.exit(0)

def regular(path):
    if not stat.S_ISREG(path.stat().st_mode):
        fail("Choose a regular file", 400)

def read_bytes(path):
    regular(path)
    with path.open("rb") as source:
        data = source.read(MAX + 1)
    if len(data) > MAX:
        fail("The editor supports files up to 256 KiB", 413)
    if b"\x00" in data:
        fail("Binary files cannot be opened in the text editor", 415)
    return data

def revision(data):
    return hashlib.sha256(data).hexdigest()

def main():
    args = json.loads(sys.argv[1])
    root = Path(args["root"]).resolve(strict=True)
    raw = args.get("path", str(root))
    if args.get("trainingConfig") and args["operation"] == "read":
        candidates = [root / "conf.json", root / "Spiking_RL/conf.json", root / "Spiking-RL/conf.json"]
        candidates = list(dict.fromkeys(candidate.resolve() for candidate in candidates if candidate.is_file()))
        if not candidates:
            fail("Spiking-RL conf.json not found. Set the Studio file root to the training checkout or its parent.", 404)
        if len(candidates) != 1:
            fail("Multiple conf.json files found. Set the Studio file root to the intended Spiking-RL checkout.", 409)
        raw = str(candidates[0])
    path = Path(raw) if raw.startswith("/") else root / raw
    path = path.resolve(strict=True)
    if path != root and root not in path.parents:
        fail("Path is outside this server's file root", 403)
    op = args["operation"]
    if op == "image":
        if path.name != "wins_LQ.png":
            fail("Choose the trial's wins_LQ.png image", 400)
        regular(path)
        with path.open("rb") as source:
            data = source.read(1048577)
            modified = os.fstat(source.fileno()).st_mtime
        if len(data) > 1048576:
            fail("The image preview supports PNG files up to 1 MiB", 413)
        if not data.startswith(b"\x89PNG\r\n\x1a\n"):
            fail("The trial image is not a PNG file", 415)
        return {"path": str(path), "size": len(data), "modified": modified,
                "dataUrl": "data:image/png;base64," + base64.b64encode(data).decode("ascii")}
    if op == "list":
        if not path.is_dir():
            fail("Choose a directory")
        entries = []
        truncated = False
        with os.scandir(path) as scan:
            for entry in scan:
                if len(entries) >= 500:
                    truncated = True
                    break
                try:
                    resolved = Path(entry.path).resolve()
                    blocked = resolved != root and root not in resolved.parents
                    info = entry.stat(follow_symlinks=True)
                    kind = "blocked" if blocked else "directory" if stat.S_ISDIR(info.st_mode) else "file" if stat.S_ISREG(info.st_mode) else "blocked"
                    entries.append({"name": entry.name, "path": str(path / entry.name), "type": kind, "size": info.st_size, "modified": info.st_mtime})
                except (OSError, ValueError, RuntimeError):
                    continue
        entries.sort(key=lambda entry: (entry["type"] != "directory", entry["name"].lower()))
        return {"root": str(root), "path": str(path), "parent": None if path == root else str(path.parent), "entries": entries, "truncated": truncated}
    if op == "read":
        data = read_bytes(path)
        return {"path": str(path), "content": data.decode("utf-8"), "revision": revision(data), "size": len(data)}
    if op == "write":
        data = args["content"].encode("utf-8")
        if len(data) > MAX or b"\x00" in data:
            fail("Save UTF-8 text without null bytes, up to 256 KiB", 413)
        # Serialize dashboard saves, including concurrent cold Worker instances.
        key = hashlib.sha256(str(path).encode()).hexdigest()
        lock_directory = Path(tempfile.gettempdir()) / "disttrainer-file-locks"
        lock_directory.mkdir(mode=0o700, exist_ok=True)
        with (lock_directory / key).open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            current = read_bytes(path)
            if revision(current) != args.get("revision"):
                fail("File changed on the server. Reload it before saving again.", 409)
            if current == data:
                return {"path": str(path), "revision": revision(data), "size": len(data), "backup": None}
            backup_dir = root / ".disttrainer" / "backups"
            backup_dir = backup_dir.resolve()
            if root not in backup_dir.parents:
                fail("Backup directory is outside the file root", 403)
            backup_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
            backup = backup_dir / (key + "-" + uuid.uuid4().hex + ".bak")
            with backup.open("xb") as target:
                os.chmod(backup, 0o600)
                target.write(current)
            mode = stat.S_IMODE(path.stat().st_mode)
            fd, temporary = tempfile.mkstemp(prefix=".disttrainer-", dir=path.parent)
            try:
                with os.fdopen(fd, "wb") as target:
                    target.write(data)
                    target.flush()
                    os.fsync(target.fileno())
                    os.fchmod(target.fileno(), mode)
                if revision(read_bytes(path)) != args["revision"]:
                    fail("File changed on the server. Reload it before saving again.", 409)
                os.replace(temporary, path)
            finally:
                if os.path.exists(temporary):
                    os.unlink(temporary)
        return {"path": str(path), "revision": revision(data), "size": len(data), "backup": str(backup)}
    if op == "log":
        regular(path)
        with path.open("rb") as source:
            source.seek(0, os.SEEK_END)
            size = source.tell()
            source.seek(max(0, size - 65536))
            output = source.read(65536).decode("utf-8", errors="replace")
        exit_path = path.with_suffix(".exit")
        code = int(exit_path.read_text().strip()) if exit_path.is_file() else None
        return {"output": output, "exitCode": code, "running": code is None, "truncated": size > 65536, "logPath": str(path)}
    fail("Unknown file operation")

try:
    print(json.dumps(main(), ensure_ascii=True))
except FileNotFoundError:
    fail("File or directory not found", 404)
except PermissionError:
    fail("Permission denied on this server", 403)
except UnicodeError:
    fail("The editor supports UTF-8 text files", 415)
except (OSError, ValueError, RuntimeError):
    fail("The file operation failed on this server", 400)
`;

export function fileCommand(operation, root, options) {
  return `python3 -c ${shellQuote(FILE_SCRIPT)} ${shellQuote(JSON.stringify({ ...options, operation, root }))}`;
}

export class FileError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

export async function fileOperation(client, operation, root, options) {
  const output = client.file ? await client.file(operation, root, options) : await client.run(fileCommand(operation, root, options));
  // Shell startup profiles can print diagnostics. Our single-line JSON result
  // is the final line, and JSON-escaped newlines in file content stay intact.
  let result;
  try { result = JSON.parse(output.trim().split('\n').at(-1)); }
  catch { throw new FileError('The server did not return a file result. Check that python3 is installed.', 502); }
  if (result.error) throw new FileError(result.error, result.status);
  return result;
}

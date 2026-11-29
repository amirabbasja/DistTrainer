"""Resolve the original studios.json names to IDs once, on a local machine."""
import json
import os
import sys
from pathlib import Path


def main():
    from lightning_sdk import Studio
    from lightning_sdk.utils.resolve import skip_studio_setup

    if len(sys.argv) != 3:
        raise SystemExit("Usage: python3 scripts/export_studios.py INPUT.json OUTPUT.json")
    source, destination = map(Path, sys.argv[1:])
    studios = json.loads(source.read_text())
    exported = {}
    for name, credentials in studios.items():
        os.environ["LIGHTNING_API_KEY"] = credentials["apiKey"]
        os.environ["LIGHTNING_USER_ID"] = credentials["userID"]
        # The pinned SDK otherwise starts a background heartbeat for running Studios.
        with skip_studio_setup():
            studio = Studio(
                credentials["studioName"], credentials["teamspaceName"],
                user=credentials["user"], create_ok=False, disable_secrets=True,
            )
        exported[name] = {
            "apiKey": credentials["apiKey"],
            "teamspaceId": studio.teamspace.id,
            "studioId": studio.id,
            "machine": credentials.get("machine", "cpu-4"),
        }
        for key in ("commandToRun", "interruptible"):
            if key in credentials:
                exported[name][key] = credentials[key]
    # Refuse to overwrite an existing credential file; keep the new file private.
    descriptor = os.open(destination, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, "w") as output:
        json.dump(exported, output, indent=2)
        output.write("\n")
    print(f"Exported {len(exported)} studio(s) to {destination}")


if __name__ == "__main__":
    main()

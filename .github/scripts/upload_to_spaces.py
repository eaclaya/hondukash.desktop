"""Upload Tauri installers to DigitalOcean Spaces.

The script is intentionally cross-platform so the same release step works on
GitHub's macOS and Windows runners.
"""

from __future__ import annotations

import json
import mimetypes
import os
from pathlib import Path

import boto3
from botocore.config import Config


def required_env(name: str) -> str:
    value = os.environ.get(name, "").strip()
    if not value:
        raise RuntimeError(f"Required GitHub secret or environment value is missing: {name}")
    return value


access_key = required_env("SPACES_ACCESS_KEY_ID")
secret_key = required_env("SPACES_SECRET_ACCESS_KEY")
bucket = required_env("SPACES_BUCKET")
region = required_env("SPACES_REGION")
version = required_env("RELEASE_VERSION")
platform = required_env("RELEASE_PLATFORM")
target = required_env("RELEASE_TARGET")
prefix = os.environ.get("SPACES_PREFIX", "hondukash/releases").strip("/")

bundle_root = Path("src-tauri") / "target" / target / "release" / "bundle"
patterns = ("dmg/*.dmg", "msi/*.msi", "nsis/*.exe")
installers = sorted(path for pattern in patterns for path in bundle_root.glob(pattern))
if not installers:
    raise RuntimeError(f"No installers found below {bundle_root}")

client = boto3.client(
    "s3",
    endpoint_url=f"https://{region}.digitaloceanspaces.com",
    region_name=region,
    aws_access_key_id=access_key,
    aws_secret_access_key=secret_key,
    config=Config(s3={"addressing_style": "virtual"}),
)

latest_names = {
    ("macos", ".dmg"): "hondukash-macos-universal.dmg",
    ("windows", ".msi"): "hondukash-windows-x64.msi",
    ("windows", ".exe"): "hondukash-windows-x64.exe",
}
uploaded = []

for installer in installers:
    content_type = mimetypes.guess_type(installer.name)[0] or "application/octet-stream"
    version_key = f"{prefix}/{version}/{platform}/{installer.name}"
    latest_name = latest_names.get((platform, installer.suffix.lower()), installer.name)
    latest_key = f"{prefix}/latest/{platform}/{latest_name}"

    client.upload_file(
        str(installer),
        bucket,
        version_key,
        ExtraArgs={"ContentType": content_type, "CacheControl": "public, max-age=31536000, immutable"},
    )
    client.upload_file(
        str(installer),
        bucket,
        latest_key,
        ExtraArgs={"ContentType": content_type, "CacheControl": "no-cache"},
    )
    uploaded.append({"file": installer.name, "version_key": version_key, "latest_key": latest_key})

manifest = json.dumps(
    {"version": version, "platform": platform, "files": uploaded},
    indent=2,
).encode()
client.put_object(
    Bucket=bucket,
    Key=f"{prefix}/latest/{platform}/manifest.json",
    Body=manifest,
    ContentType="application/json",
    CacheControl="no-cache",
)

for entry in uploaded:
    print(f"Uploaded s3://{bucket}/{entry['version_key']}")
    print(f"Updated  s3://{bucket}/{entry['latest_key']}")

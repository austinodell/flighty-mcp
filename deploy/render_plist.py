#!/usr/bin/env python3
"""Render LaunchAgent plists and compare package versions.

deploy/install.sh and deploy/update.sh use this so a rewritten plist keeps
environment variables that are not in the template (CF_ACCESS_TEAM_DOMAIN,
CF_ACCESS_AUD, and anything else set on the Mac). Template keys are refreshed.
Values are never printed.
"""

from __future__ import annotations

import argparse
import json
import plistlib
import sys
from pathlib import Path


def parse_version(value: str) -> tuple[list[int], list[str] | None]:
    """Parse a semver-ish version. Empty means 'not installed'."""
    text = value.strip()
    if text.startswith("v") or text.startswith("V"):
        text = text[1:]
    if "+" in text:
        text = text.split("+", 1)[0]
    if not text:
        raise ValueError("empty version")
    if "-" in text:
        core, pre = text.split("-", 1)
        pre_ids = [part for part in pre.split(".") if part != ""]
        if not pre_ids:
            pre_ids = None
    else:
        core, pre_ids = text, None
    nums: list[int] = []
    for part in core.split("."):
        if not part.isdigit():
            raise ValueError(f"invalid version: {value}")
        nums.append(int(part))
    if not nums or len(nums) > 3:
        raise ValueError(f"invalid version: {value}")
    while len(nums) < 3:
        nums.append(0)
    return nums, pre_ids


def compare_versions(remote: str, local: str) -> int:
    """Return 1 if remote is newer, 0 if equal, -1 if remote is older.

    An empty local version is older than any valid remote version.
    """
    remote_v = parse_version(remote)
    if local.strip() == "":
        return 1
    local_v = parse_version(local)
    if remote_v[0] != local_v[0]:
        return 1 if remote_v[0] > local_v[0] else -1
    return _compare_pre(remote_v[1], local_v[1])


def _compare_pre(remote: list[str] | None, local: list[str] | None) -> int:
    # A release is newer than the same numbers with a prerelease.
    if remote is None and local is None:
        return 0
    if remote is None:
        return 1
    if local is None:
        return -1
    length = max(len(remote), len(local))
    for i in range(length):
        if i >= len(remote):
            return -1
        if i >= len(local):
            return 1
        left, right = remote[i], local[i]
        left_num, right_num = left.isdigit(), right.isdigit()
        if left_num and right_num:
            diff = int(left) - int(right)
            if diff:
                return 1 if diff > 0 else -1
            continue
        if left_num and not right_num:
            return -1
        if right_num and not left_num:
            return 1
        if left != right:
            return 1 if left > right else -1
    return 0


def render_plist(template: str, app: str, home: str, existing: dict | None) -> tuple[dict, list[str]]:
    text = template.replace("__APP__", app).replace("__HOME__", home)
    rendered = plistlib.loads(text.encode("utf-8"))
    preserved: list[str] = []
    if not existing:
        return rendered, preserved
    old_env = existing.get("EnvironmentVariables")
    if not isinstance(old_env, dict):
        return rendered, preserved
    new_env = rendered.get("EnvironmentVariables")
    if not isinstance(new_env, dict):
        new_env = {}
        rendered["EnvironmentVariables"] = new_env
    for key in old_env:
        if key in new_env:
            continue
        value = old_env[key]
        if isinstance(value, str) and value == "":
            continue
        new_env[key] = value
        preserved.append(str(key))
    preserved.sort()
    return rendered, preserved


def _load_existing(path: str | None) -> dict | None:
    if not path:
        return None
    file = Path(path)
    if not file.exists():
        return None
    try:
        data = plistlib.loads(file.read_bytes())
    except Exception as exc:
        raise SystemExit(f"could not read existing plist {path}: {exc}") from exc
    if not isinstance(data, dict):
        raise SystemExit(f"existing plist {path} is not a dictionary")
    return data


def _cmd_render(args: argparse.Namespace) -> int:
    template_path = Path(args.template)
    try:
        template = template_path.read_text(encoding="utf-8")
    except OSError as exc:
        sys.stderr.write(f"could not read template: {exc}\n")
        return 1
    try:
        rendered, preserved = render_plist(template, args.app, args.home, _load_existing(args.existing))
    except SystemExit as exc:
        sys.stderr.write(f"{exc}\n")
        return 1
    out = Path(args.output)
    out.parent.mkdir(parents=True, exist_ok=True)
    tmp = out.with_name(out.name + ".tmp")
    try:
        with tmp.open("wb") as fh:
            plistlib.dump(rendered, fh, fmt=plistlib.FMT_XML)
        tmp.replace(out)
    except OSError as exc:
        sys.stderr.write(f"could not write plist: {exc}\n")
        return 1
    if preserved:
        sys.stderr.write("preserved " + " ".join(preserved) + "\n")
    return 0


def _cmd_newer(args: argparse.Namespace) -> int:
    try:
        result = compare_versions(args.remote, args.local)
    except ValueError as exc:
        sys.stderr.write(f"{exc}\n")
        return 2
    if result > 0:
        return 0
    if result == 0:
        return 10
    return 11


def _cmd_read_version(args: argparse.Namespace) -> int:
    file = Path(args.path)
    if not file.is_file():
        return 0
    try:
        data = json.loads(file.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        sys.stderr.write(f"invalid package.json: {exc}\n")
        return 2
    version = str(data.get("version") or "").strip()
    if version:
        sys.stdout.write(version + "\n")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Render LaunchAgent plists and compare versions.")
    sub = parser.add_subparsers(dest="cmd", required=True)

    render = sub.add_parser("render", help="substitute a template and keep extra env vars")
    render.add_argument("--template", required=True)
    render.add_argument("--output", required=True)
    render.add_argument("--app", required=True)
    render.add_argument("--home", required=True)
    render.add_argument("--existing", default="")
    render.set_defaults(func=_cmd_render)

    newer = sub.add_parser("newer", help="exit 0 if remote is newer, 10 if equal, 11 if older")
    newer.add_argument("--remote", required=True)
    newer.add_argument("--local", default="")
    newer.set_defaults(func=_cmd_newer)

    read_version = sub.add_parser("read-version", help="print package.json version")
    read_version.add_argument("path")
    read_version.set_defaults(func=_cmd_read_version)

    args = parser.parse_args(argv)
    return int(args.func(args))


if __name__ == "__main__":
    sys.exit(main())

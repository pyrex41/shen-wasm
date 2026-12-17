"""Prepare verified upstream inputs in the temporary Bifrost checkout."""
import os
from pathlib import Path

v = os.environ["SHEN_KERNEL"]
src = Path(os.environ["BIFROST_KERNEL"])
sha = os.environ["BIFROST_SHA256"]
if (src / "VERSION").read_text().strip() != v:
    raise SystemExit("kernel version mismatch")

import re
commit = os.environ["SHEN_RELEASE_COMMIT"]
if not re.fullmatch("[a-f0-9]{40}", commit):
    raise SystemExit("expected full upstream release commit")

import datetime
import json
pin = Path("shen-kernel.json")
data = json.loads(pin.read_text())
old = data["version"]
if not all((src / "klambda" / f["filename"]).is_file() for f in data["files"]):
    raise SystemExit("review bootstrap KLambda module list")
if old == v:
    if data["sha256"] != sha or data["commit"] != commit:
        raise SystemExit("release pin conflicts with candidate")
else:
    date = datetime.date.fromisoformat(os.environ["SHEN_RELEASE_DATE"])
    data.update(version=v, tag=f"shen-{v}", commit=commit, sha256=sha, release_date=str(date))
    pin.write_text(json.dumps(data, indent=2) + "\n")
    for name in ["port/evaluator/base/evaluator.shen", "port/evaluator/node/identity.shen",
                 "scripts/bootstrap-shen.mjs", "scripts/test-shen-suite.mjs"]:
        path = Path(name)
        text = path.read_text()
        if old not in text:
            raise SystemExit(f"review version references in {name}")
        path.write_text(text.replace(old, v))

# This port replaces its single bundled kernel. Review the next candidate
# against the release that will be in this checkout after the PR merges.
profile = Path("bifrost-upgrade.json")
settings = json.loads(profile.read_text())
settings.update(baseline=v, digest=sha)
profile.write_text(json.dumps(settings, indent=2) + "\n")

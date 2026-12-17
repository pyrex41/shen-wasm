"""Load the newly built evaluator and ask its kernel for the version."""
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

candidate = Path(sys.argv[1])
if candidate.read_bytes() != Path("port/evaluator/generated/toplevel.shen").read_bytes():
    raise SystemExit("stale evaluator input")
with TemporaryDirectory() as tmp:
    probe = Path(tmp) / "probe.shen"
    probe.write_text('(output "BIFROST-PASS shen-wasm ~A~%" (version))\n')
    subprocess.run(["node_modules/.bin/tsx", "scripts/shen-wasm-cli.mjs",
                    "run", str(probe)], check=True)

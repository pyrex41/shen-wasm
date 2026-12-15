#!/bin/sh
set -eu
export SHEN_WASM_ROOT="$(pwd)"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cat > "$tmp/shen-compose" <<'WRAPPER'
#!/bin/sh
exec tsx "$SHEN_WASM_ROOT/scripts/shen-wasm-cli.mjs" compose "$@"
WRAPPER
chmod +x "$tmp/shen-compose"
cli="$SHEN_WASM_ROOT/scripts/shen-wasm-cli.mjs"
(
  cd build/shen-compose
  tsx --stack-size=4000 "$cli" eval -e '(set *hush* true)' \
    -l source-positions.shen -l tests/test-composition.shen > "$tmp/results"
  grep '^Composition tests passed\.' "$tmp/results"
)
python3 build/shen-compose/tests/cli.py "$tmp/shen-compose"

# Confirm the generated source runs on the same image.
cd "$tmp"
mkdir base port out
echo '(define answer -> 0)' > base/lib.shen
echo '(features "change")' > port/manifest.shen
echo '(target "lib.shen") (override answer) (define answer -> 42)' > port/change.shen
./shen-compose --source base --file lib.shen --layer port --output out
tsx "$cli" eval -l out/lib.shen -e '(answer)' > answer.txt
grep -qx 42 answer.txt
echo 'Generated Shen executed successfully.'

{
  description = "shen-wasm: Self-hosted Shen 43.7 -> WebAssembly 3.0 GC compiler & Racket/Rosette Z3 SMT superoptimizer";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    flake-utils.url = "github:numtide/flake-utils";
    wasm-superopt.url = "github:pyrex41/wasm-superopt";
  };

  outputs = { self, nixpkgs, flake-utils, wasm-superopt }:
    flake-utils.lib.eachDefaultSystem (system:
      let
        pkgs = import nixpkgs { inherit system; };
        # ShenOSKernel release pinned in shen-kernel.json: fetched by its archive
        # SHA-256 (the same hash scripts/fetch-kernel.mjs checks) and unpacked.
        # Not vendored; the shellHook copies it to vendor/shen-<version>/.
        pin = builtins.fromJSON (builtins.readFile ./shen-kernel.json);
        shen-kernel = pkgs.runCommand "ShenOSKernel-${pin.version}" {
          src = pkgs.fetchurl {
            url = "https://github.com/${pin.repo}/releases/download/${pin.tag}/ShenOSKernel-${pin.version}.tar.gz";
            sha256 = pin.sha256;
          };
        } ''
          mkdir -p $out
          tar -xzf $src -C $out --strip-components=1
        '';
      in
      {
        packages.shen-kernel = shen-kernel;

        devShells.default = pkgs.mkShell {
          packages = with pkgs; [
            nodejs_22
            wasmtime
            racket
            z3
          ];

          shellHook = ''
            node scripts/fetch-kernel.mjs --from ${shen-kernel}
            export RACKET_BIN="${pkgs.racket}/bin/racket"
            export WASM_SUPEROPT_ROSETTE_CLI="${wasm-superopt}/rosette/shen-wasm/cli.rkt"
            export WASM_SUPEROPT_LLM_CLI="${wasm-superopt}/llm/src/cli.ts"
            echo "shen-wasm dev shell ready (Node $(node -v), Wasmtime $(wasmtime --version | awk '{print $2}'), Racket $(racket --version | awk '{print $4}'), Z3 $(z3 --version | awk '{print $3}'))"
            echo "First-time Rosette setup: raco pkg install --auto rosette"
            echo "Verification matrix:"
            echo "  npm run lint && npm run test:smoke && npm run bootstrap:shen && npm run test:shen-suite && npm run test:rosette && npm run build"
          '';
        };
      });
}

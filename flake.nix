{
  description = "Split: receipt-splitting web app (dev shell for running the browser tests on NixOS)";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/aa994752b26810444f71141fd14eb427c0748824";

  outputs = { self, nixpkgs }:
    let
      systems = [ "x86_64-linux" "aarch64-linux" ];
      forAll = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    in {
      # The Python `playwright` package (pinned in tests/requirements.txt to the same version as
      # nixpkgs' playwright-driver) ships a Node binary and expects downloaded browsers, neither of
      # which runs on NixOS. Point it at Node and the browsers from nixpkgs instead.
      devShells = forAll (pkgs: {
        default = pkgs.mkShell {
          packages = [ pkgs.nodejs ];
          PLAYWRIGHT_NODEJS_PATH = "${pkgs.nodejs}/bin/node";
          PLAYWRIGHT_BROWSERS_PATH = "${pkgs.playwright-driver.browsers}";
          PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS = "true";
          # Prebuilt wheels in the venv (greenlet, used by playwright) need libstdc++.
          LD_LIBRARY_PATH = pkgs.lib.makeLibraryPath [ pkgs.stdenv.cc.cc.lib ];
          shellHook = ''
            echo "playwright-driver ${pkgs.playwright-driver.version} (tests/requirements.txt must pin the same version)"
          '';
        };
      });
    };
}

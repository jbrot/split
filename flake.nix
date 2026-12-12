{
  description = "Split: receipt-splitting web app (dev shells for the browser tests and for deploying)";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/aa994752b26810444f71141fd14eb427c0748824";

  outputs = { self, nixpkgs }:
    let
      systems = [ "x86_64-linux" "aarch64-linux" ];
      # Terraform's license (BSL) counts as unfree in nixpkgs.
      forAll = f: nixpkgs.lib.genAttrs systems (system:
        f (import nixpkgs { inherit system; config.allowUnfreePredicate = pkg: nixpkgs.lib.getName pkg == "terraform"; }));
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

        # ./deploy.sh: Terraform, the AWS CLI, and Python + pip to build the Lambda package.
        deploy = pkgs.mkShell {
          packages = [ pkgs.terraform pkgs.awscli2 (pkgs.python313.withPackages (ps: [ ps.pip ])) ];
        };
      });
    };
}

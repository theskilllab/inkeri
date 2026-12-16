{
  description = "Inkeri development tools";

  # The shell's rustc comes from this pin, not from rust-toolchain.toml (which CI uses).
  # When bumping Rust in rust-toolchain.toml, check what this nixpkgs ships.
  # nixos-26.11 ships Rust 1.99, as CI pins.
  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.11";

  outputs = { nixpkgs, ... }:
    let
      # No x86_64-darwin: nixpkgs 26.11 dropped Intel Macs.
      systems = [ "x86_64-linux" "aarch64-linux" "aarch64-darwin" ];
      forAllSystems = f: nixpkgs.lib.genAttrs systems (system: f (import nixpkgs { inherit system; }));
    in {
      devShells = forAllSystems (pkgs: {
        default = pkgs.mkShell {
          packages = with pkgs; [
            cargo
            clippy
            curl
            docker
            docker-compose
            gcc
            git
            just
            lld
            nodejs_24
            openssl
            pkg-config
            rustc
            rustfmt
            zstd
          ] ++ pkgs.lib.optionals pkgs.stdenv.hostPlatform.isLinux [
            atk
            cairo
            dbus
            gdk-pixbuf
            gettext
            glib
            glib-networking
            gtk3
            harfbuzz
            mold
            pango
            sqlite
            webkitgtk_4_1
          ];

          # On Linux, link with mold: nixpkgs' rustc otherwise uses GNU ld, which takes most of
          # a small rebuild (about four times as long as mold). nixpkgs' mold also keeps the
          # library paths Nix programs need to start, which lld from this shell does not.
          # Set per target, so macOS and WASM builds are not affected.
          CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS = "-C link-arg=-fuse-ld=mold";
          CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_RUSTFLAGS = "-C link-arg=-fuse-ld=mold";
        };
      });
    };
}

{ pkgs, stdenv, glib, ... }:

let
  uuid = "papelwm@reystefan.github.com";
in
stdenv.mkDerivation {
  pname = "gnome-shell-extension-papelwm";
  version = "unstable";
  src = ./.;

  makeFlags = [ "SOURCE=$(src)" "EXT_DIR=$(out)/share/gnome-shell/extensions" ];

  nativeBuildInputs = with pkgs;
    [ glib
    ];

  passthru = {
    extensionPortalSlug = "papelwm";
    extensionUuid = uuid;
  };
}

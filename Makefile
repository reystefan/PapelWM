ifdef $$XDG_DATA_HOME
XDG_DATA_HOME := $$XDG_DATA_HOME
else
XDG_DATA_HOME := ${HOME}/.local/share
endif

SOURCE      := $$PWD
EXT_ID      := papelwm@reystefan.github.com
EXT_DIR     := $(XDG_DATA_HOME)/gnome-shell/extensions
TARGET      := $(EXT_DIR)/$(EXT_ID)

CONFIG_FILES   = config/user.css
GSCHEMA_FILES  = schemas/org.gnome.shell.extensions.papelwm.gschema.xml
JS_FILES       = $(wildcard *.js) $(wildcard shared/*.js) $(wildcard core/*.js) $(wildcard core/blur/*.js) $(wildcard niri/*.js) $(wildcard overview/*.js) $(wildcard tiling/*.js) $(wildcard ui/*.js) $(wildcard shell/*.js) $(wildcard prefs/*.js)
UI_FILES       = $(wildcard prefs/*.ui)
RESOURCE_FILES = $(wildcard resources/*)

RELEASE_FILES = $(JS_FILES) $(UI_FILES) $(RESOURCE_FILES) \
				$(CONFIG_FILES) $(GSCHEMA_FILES) \
				schemas/gschemas.compiled \
				metadata.json \
				stylesheet.css \
				LICENSE \
				NOTICE

PACK_SOURCES = shared core tiling niri overview ui shell prefs resources config LICENSE NOTICE
PACK_FLAGS   = --force --schema=$(GSCHEMA_FILES) $(addprefix --extra-source=,$(PACK_SOURCES))
BUNDLE       = $(EXT_ID).shell-extension.zip

ifneq (,$(shell command -v gnome-extensions))
GNOME_EXT_DISABLE := gnome-extensions disable
else
GNOME_EXT_DISABLE := gnome-shell-extension-tool --disable
endif

SHELL=/bin/bash

## Update compiled files
all: $(RELEASE_FILES)

## Install PapelWM on this system
install: schemas/gschemas.compiled
	@if [[ ! -L "$(TARGET)" && -d "$(TARGET)" ]]; \
	then                                    \
		echo;                               \
		echo "INSTALL FAILED:";             \
		echo;                               \
		echo "A previous (non-symlinked) installation of PapelWM already exists at:"; \
		echo "'$(TARGET)'.";                   \
		echo;                               \
		echo "Please remove the installed version from that path and re-run this install script."; \
		echo;                               \
		exit 1;                             \
	fi
	@$(call rich_echo,"MKDIR","$(EXT_DIR)")
	@mkdir -p $(EXT_DIR)
	@$(call rich_echo,"LINK","$(EXT_ID)")
	@ln -snf $(SOURCE) $(TARGET)
	@echo
	@echo "INSTALL SUCCESSFUL:"
	@echo
	@echo "If this is the first time installing PapelWM, then please logout/login"
	@echo "and enable the PapelWM extension, either with the GNOME Extensions application,"
	@echo "or manually by executing the following command from a terminal:"
	@echo
	@echo "gnome-extensions enable $(EXT_ID)"
	@echo

## Uninstall PapelWM from this system
uninstall:
	@$(call rich_echo,"GNOME_EXT_DISABLE", "$(EXT_ID)")
	@$(GNOME_EXT_DISABLE) $(EXT_ID)
	@if [[ `readlink -f $(TARGET)` != `readlink -f $$PWD` ]]; \
	then                                                   \
		echo "'$(TARGET)' does not link to '$$PWD', refusing to remove."; \
		exit 1;                                             \
	fi
	@if [ -L $(TARGET) ];                                     \
	then                                                   \
		$(call rich_echo,"RM", "$(TARGET)")                   \
		rm $(TARGET);                                         \
	else                                                   \
		read -p "Remove $(TARGET)? (y/N): " -n 1 -r           \
		echo                                               \
		[[ $$REPLY =~ ^[Yy]$ ]] && rm -rf $(TARGET);       \
	fi


## Generate a release bundle for review on GNOME Extensions
release: $(BUNDLE)


$(BUNDLE): $(RELEASE_FILES)
	@$(call rich_echo,"PACK","$@")
	@gnome-extensions pack $(PACK_FLAGS) .

schemas/gschemas.compiled: $(GSCHEMA_FILES)
	@$(call rich_echo,"MAKE","$@")
	@$(MAKE) -C schemas gschemas.compiled

## Run static checks and unit tests
check:
	@./scripts/check.sh

.PHONY: install uninstall release check

include lib.mk

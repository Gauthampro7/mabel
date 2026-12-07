CC ?= gcc
CFLAGS ?= -std=c11 -O3 -march=native -flto -Wall -Wextra
PKGS := gtk4 epoxy pangocairo
PKG_CFLAGS := $(shell pkg-config --cflags $(PKGS))
PKG_LIBS := $(shell pkg-config --libs $(PKGS)) -lm

TARGET := formulawall-renderer

.PHONY: all check install clean

all: $(TARGET)

$(TARGET): renderer.c
	$(CC) $(CFLAGS) $< -o $@ $(PKG_CFLAGS) $(PKG_LIBS)

check: $(TARGET)
	node --check extension.js
	glib-compile-schemas --strict --dry-run schemas
	@echo "FormulaWall build, JS syntax, and GSettings schema checks passed."

install:
	./install.sh

clean:
	rm -f $(TARGET)

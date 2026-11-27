# dsh-yazi — build and test entry points.

NODE ?= node

.PHONY: help build vendor test check probe clean

help:
	@echo "make build   regenerate vendor.js and client.js"
	@echo "make vendor  re-fetch xterm and rewrite src/client/vendor.js"
	@echo "make test    run node --test"
	@echo "make check   build + test"
	@echo "make probe   smoke-test the running GUI's upgrade route (401 vs 101)"

vendor:
	$(NODE) scripts/vendor.mjs --refresh

build:
	$(NODE) scripts/build-client.mjs

test:
	$(NODE) --test

check: build test

probe:
	$(NODE) scripts/probe.mjs

clean:
	rm -f client.js src/client/vendor.js

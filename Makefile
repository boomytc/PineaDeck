.DEFAULT_GOAL := help
.PHONY: help install run lint test deploy-board clean clean-venv

PYTHON := .venv/bin/python

help:
	@echo "Pinea Deck commands:"
	@echo "  make install       Create local .venv and install package with dev dependencies"
	@echo "  make run           Start FastAPI telemetry hub and local management console"
	@echo "  make lint          Run ruff checks and Python bytecode compilation checks"
	@echo "  make test          Run pytest suite in local .venv"
	@echo "  make deploy-board  Package and deploy board/ MaixApp to the connected board"
	@echo "  make clean         Remove caches, build artifacts, and transient storage files"
	@echo "  make clean-venv    Remove local .venv directory"

install:
	@if command -v uv >/dev/null 2>&1; then \
		uv venv --python 3.12 .venv || uv venv .venv; \
		uv pip install --python .venv/bin/python -e ".[dev]"; \
	else \
		python3 -m venv .venv; \
		.venv/bin/pip install -e ".[dev]"; \
	fi

run:
	$(PYTHON) -m pinea_deck.cli serve

lint:
	$(PYTHON) -m ruff check .
	$(PYTHON) -m compileall -q -x '.*\.venv.*' .

test:
	$(PYTHON) -m pytest

deploy-board:
	$(PYTHON) -m pinea_deck.cli deploy-board

clean:
	find . -path './.venv' -prune -o -type d \( -name '__pycache__' -o -name '.pytest_cache' -o -name '.ruff_cache' -o -name '*.egg-info' \) -prune -exec rm -rf {} +
	rm -rf build dist
	@if [ -d storage ]; then find storage -mindepth 1 ! -name '.gitignore' -exec rm -rf {} +; fi

clean-venv:
	rm -rf .venv

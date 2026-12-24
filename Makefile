.PHONY: help check test build dev run-daemon clean

PYTHON := $(shell if [ -x .venv/bin/python ]; then echo .venv/bin/python; elif [ -x .venv/Scripts/python.exe ]; then echo .venv/Scripts/python.exe; elif command -v python3 >/dev/null 2>&1; then echo python3; else echo python; fi)

.DEFAULT_GOAL := help

help:
	@echo "PineaDeck 常用命令:"
	@echo "  make check       静态检查（Rust clippy -D warnings + pnpm check + 板端 Python ruff/compileall）"
	@echo "  make test        全量测试（Rust workspace + pnpm test + 板端 Python pytest）"
	@echo "  make build       构建前端与全部 Rust 二进制（pinea 与 pinea-deck-desktop）"
	@echo "  make dev         构建前端资源并启动 Tauri 桌面端应用"
	@echo "  make run-daemon  启动无头守护进程（pinea daemon start）"
	@echo "  make clean       清理 Python 与前端构建缓存（保留 .venv、node_modules 与 target）"

check:
	cargo clippy --workspace --all-targets -- -D warnings
	pnpm run check
	$(PYTHON) -m ruff check board_sdk plugins tests examples crates/pinea-device/src/deploy.py
	$(PYTHON) -m compileall -q board_sdk plugins tests examples

test:
	cargo test --workspace
	pnpm run test
	$(PYTHON) -m pytest tests/test_board_sdk_and_sys_monitor.py

build:
	pnpm run build
	cargo build --workspace

dev:
	pnpm run build
	cargo run -p pinea-deck-desktop

run-daemon:
	cargo run -p pinea-cli -- daemon start

clean:
	rm -rf .pytest_cache .ruff_cache packages/plugin-sdk/dist packages/plugin-sdk/dist-test apps/desktop/dist plugins/sys_monitor/ui/dist
	find board_sdk plugins tests examples -type d -name '__pycache__' -exec rm -rf {} + 2>/dev/null || true
	find board_sdk plugins tests examples -type f \( -name '*.pyc' -o -name '*.pyo' \) -delete 2>/dev/null || true

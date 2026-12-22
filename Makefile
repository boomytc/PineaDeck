.PHONY: help install run deploy-plugin list-plugins lint test clean clean-venv

VENV := .venv
PYTHON := $(VENV)/bin/python
PLUGIN ?= sys_monitor

.DEFAULT_GOAL := help

help:
	@echo "Pinea Deck 常用命令:"
	@echo "  make install                   创建本地 .venv 并安装项目与测试依赖"
	@echo "  make run                       启动基座与插件 FastAPI 服务（默认 0.0.0.0:8895）"
	@echo "  make list-plugins              列出全部已发现的内置与外部插件"
	@echo "  make deploy-plugin PLUGIN=...  打包并原子部署指定原生插件至松果 CAM（默认 sys_monitor）"
	@echo "  make lint                      运行 ruff 静态检查与字节码编译校验"
	@echo "  make test                      运行 pytest 单元测试"
	@echo "  make clean                     清理缓存与临时产物（保留 .venv 与 storage/.gitignore）"
	@echo "  make clean-venv                删除本地 .venv 虚拟环境"

install:
	@if command -v uv >/dev/null 2>&1; then \
		uv venv $(VENV) --python 3.12; \
		uv pip install --python $(PYTHON) -e ".[dev]"; \
	else \
		python3 -m venv $(VENV); \
		$(PYTHON) -m pip install --upgrade pip; \
		$(PYTHON) -m pip install -e ".[dev]"; \
	fi

run:
	$(PYTHON) -m pinea_deck.cli serve

list-plugins:
	$(PYTHON) -m pinea_deck.cli plugins list

deploy-plugin:
	$(PYTHON) -m pinea_deck.cli plugins deploy $(PLUGIN)

lint:
	$(PYTHON) -m ruff check .
	$(PYTHON) -m compileall -q -x '.*\.venv.*' .

test:
	$(PYTHON) -m pytest

clean:
	find . -maxdepth 5 -path './.venv' -prune -o -type d \( -name '__pycache__' -o -name '.pytest_cache' -o -name '.ruff_cache' -o -name '*.egg-info' \) -exec rm -rf {} +
	find . -maxdepth 5 -path './.venv' -prune -o -type f \( -name '*.pyc' -o -name '*.pyo' \) -delete
	find storage -mindepth 1 ! -name '.gitignore' -delete 2>/dev/null || true

clean-venv:
	rm -rf $(VENV)

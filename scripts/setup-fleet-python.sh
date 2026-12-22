#!/usr/bin/env bash
# Run inside the admitted check service. Both hosts ship Python 3.14,
# beyond the pinned CPU torch wheels. Keep 3.13 and uv in this run only.
set -euo pipefail
target=${1:?expected absolute path in the disposable job directory}
[[ $target == /* && ! -e $target ]]
tools="$target-tools"
mkdir -m 700 "$tools"
export UV_PYTHON_INSTALL_DIR="$tools/runtime" UV_CACHE_DIR="$tools/cache"
export UV_PYTHON_BIN_DIR="$tools/bin" UV_NO_CONFIG=1 UV_NATIVE_TLS=1
export PIP_DISABLE_PIP_VERSION_CHECK=1 CUDA_VISIBLE_DEVICES=""
python3 -m venv "$tools/bootstrap"
"$tools/bootstrap/bin/pip" install --quiet uv==0.9.18
uv="$tools/bootstrap/bin/uv"
"$uv" python install 3.13 --no-bin
python=$("$uv" python find --managed-python 3.13)
PATH="${python%/*}:$PATH" bash scripts/setup-check-python.sh --torch "$target"

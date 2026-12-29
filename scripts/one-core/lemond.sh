#!/bin/bash
# lemond.sh : the one-core Lemonade on :13505 with its own folder for compiled GPU programs
O=/data/home/ogai-e-src/one-core; mkdir -p $O/glcache
cd ~/wednesday/oga-wt/ogai-e/lemonade/dist/lemonade-embeddable-2026.52.0-ubuntu-x64
export GGML_VK_VISIBLE_DEVICES=0 __GL_SHADER_DISK_CACHE_SIZE=4294967296 __GL_SHADER_DISK_CACHE_PATH=$O/glcache
exec ./lemond --port 13505 --host 127.0.0.1 --no-broadcast --log-file enabled $O/lemon/cache $O/lemon/config

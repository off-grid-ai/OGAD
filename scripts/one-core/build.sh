#!/bin/bash
# One core library (our ggml), with the text, image and speech engines all built on it.
set -e
# ENGINE_SRC: the llama.cpp tree whose ggml is the core. ONE_CORE_OUT: where the build goes.
R=${ONE_CORE_HOME:-/data/home/ogai-e-src}; L_SRC=${ENGINE_SRC:-$R/llama-ptq}; O=${ONE_CORE_OUT:-$R/one-core}; P=$O/prefix; J="nice -n 10 taskset -c 0-7"; mkdir -p $O
# ONE_CORE_GPU=cuda builds the same core on CUDA instead of Vulkan (CUDA_HOME: the toolkit).
GPU="-DGGML_VULKAN=ON"
if [ "$(uname)" = Darwin ]; then J="nice -n 10 arch -arm64"; GPU="-DGGML_METAL=ON -DCMAKE_OSX_DEPLOYMENT_TARGET=14.0"; fi
if [ "${ONE_CORE_GPU:-vulkan}" = cuda ]; then
  C=${CUDA_HOME:-/data/home/ogad-action/llama-src/cuda13/root}; export PATH=$C/bin:$PATH LIBRARY_PATH=$C/lib:$C/lib/stubs
  GPU="-DGGML_CUDA=ON -DCMAKE_CUDA_ARCHITECTURES=${CUDA_ARCH:-120} -DCMAKE_CUDA_COMPILER=$C/bin/nvcc -DCMAKE_CUDA_FLAGS=-DCCCL_DISABLE_CTK_COMPATIBILITY_CHECK -DCUDAToolkit_ROOT=$C"
  RUN=";$C/lib"
fi
D="-DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=ON -DCMAKE_PREFIX_PATH=$P -DCMAKE_INSTALL_RPATH=$P/lib${RUN:-} -DCMAKE_BUILD_RPATH=$P/lib${RUN:-}"
F="-DGGML_MAX_NAME=160"
# The engines must read the core's own headers: a ggml from Homebrew or the system would otherwise come first.
E="$F -I$P/include"
step(){ local n=$1; shift; "$@" > $O/$n.log 2>&1 || { echo "FAILED $n"; grep -E "error|Error" -A3 $O/$n.log | head -20; return 1; }; echo "ok $n $(date +%T)"; }
rm -rf $O/core-src; cp -r $L_SRC/ggml $O/core-src; [ -f $O/core-src/ggml.pc.in ] || cp $R/one-core/ggml.pc.in $O/core-src/
step core-cfg $J cmake -S $O/core-src -B $O/core $D -DCMAKE_C_FLAGS=$F -DCMAKE_CXX_FLAGS=$F $GPU -DGGML_BUILD_TESTS=OFF -DGGML_BUILD_EXAMPLES=OFF -DCMAKE_INSTALL_PREFIX=$P
step core $J cmake --build $O/core -j 6
step core-install cmake --install $O/core
step whisper-cfg $J cmake -S $R/whisper-one -B $O/whisper $D "-DCMAKE_C_FLAGS=$E" "-DCMAKE_CXX_FLAGS=$E" -DWHISPER_USE_SYSTEM_GGML=ON -DWHISPER_BUILD_TESTS=OFF && step whisper $J cmake --build $O/whisper -j 6 || W=1
step sd-cfg $J cmake -S $R/stable-diffusion.cpp -B $O/sd $D "-DCMAKE_C_FLAGS=$E" "-DCMAKE_CXX_FLAGS=$E" -DSD_USE_SYSTEM_GGML=ON -DSD_USE_UPSTREAM_GGML=ON -DSD_BUILD_SHARED_LIBS=ON && step sd $J cmake --build $O/sd -j 6 || S=1
step llama-cfg $J cmake -S $L_SRC -B $O/llama $D "-DCMAKE_C_FLAGS=$E" "-DCMAKE_CXX_FLAGS=$E" -DLLAMA_USE_SYSTEM_GGML=ON -DLLAMA_BUILD_TESTS=OFF -DLLAMA_BUILD_EXAMPLES=OFF && step llama $J cmake --build $O/llama -j 6 --target llama-server llama-bench || L=1
echo "failed: whisper=${W:-0} sd=${S:-0} llama=${L:-0}"
[ -z "${W:-}${S:-}${L:-}" ]

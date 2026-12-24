#!/bin/bash
# One core library (our ggml), with the text, image and speech engines all built on it.
set -e
# ENGINE_SRC: the llama.cpp tree whose ggml is the core. ONE_CORE_OUT: where the build goes.
R=${ONE_CORE_HOME:-/data/home/ogai-e-src}; L_SRC=${ENGINE_SRC:-$R/llama-ptq}; O=${ONE_CORE_OUT:-$R/one-core}; P=$O/prefix; J="nice -n 10 taskset -c ${CPUS:-0-7}"; mkdir -p $O
# ONE_CORE_GPU=cuda builds the same core on CUDA instead of Vulkan (CUDA_HOME: the toolkit).
GPU="-DGGML_VULKAN=ON"
if [ "$(uname)" = Darwin ]; then J="nice -n 10 arch -arm64"; GPU="-DGGML_METAL=ON -DCMAKE_OSX_DEPLOYMENT_TARGET=14.0"; fi
if [ "${ONE_CORE_GPU:-vulkan}" = cuda ]; then
  C=${CUDA_HOME:-/data/home/ogad-action/llama-src/cuda13/root}; export PATH=$C/bin:$PATH LIBRARY_PATH=$C/lib:$C/lib/stubs
  GPU="-DGGML_CUDA=ON -DCMAKE_CUDA_ARCHITECTURES=${CUDA_ARCH:-120} -DCMAKE_CUDA_COMPILER=$C/bin/nvcc -DCMAKE_CUDA_FLAGS=-DCCCL_DISABLE_CTK_COMPATIBILITY_CHECK -DCUDAToolkit_ROOT=$C"
  RUN=";$C/lib"
  # A core that carries sd.cpp's extension hooks (CORE_EXT=1) lets it add its own CUDA kernels.
  [ -z "${CORE_EXT:-}" ] || SD_EXT="-DSD_CUDA=ON $GPU"
fi
# ONE_CORE_TARGET=x86_64-w64-mingw32 (or aarch64-w64-mingw32) cross-builds Windows with llvm-mingw, on the CPU:
# one CPU file per processor type, picked at start, as llama.cpp's own releases do.
# ONE_CORE_TARGET=android builds arm64 phones: every CPU type, plus Adreno graphics through OpenCL (OPENCL_SDK: headers and libOpenCL.so).
if [ "${ONE_CORE_TARGET:-}" = android ]; then
  N=${ANDROID_NDK_ROOT:-$HOME/Android/Sdk/ndk/28.1.13356709}
  GPU="-DGGML_NATIVE=OFF -DGGML_OPENMP=OFF -DGGML_LLAMAFILE=OFF -DGGML_BACKEND_DL=ON -DGGML_CPU_ALL_VARIANTS=ON -DGGML_OPENCL=ON -DOpenCL_INCLUDE_DIR=$OPENCL_SDK/include -DOpenCL_LIBRARY=$OPENCL_SDK/lib/libOpenCL.so"
  X="-DCMAKE_TOOLCHAIN_FILE=$N/build/cmake/android.toolchain.cmake -DANDROID_ABI=arm64-v8a -DANDROID_PLATFORM=android-28 -DANDROID_STL=c++_shared -DCMAKE_FIND_ROOT_PATH_MODE_PACKAGE=BOTH -DLLAMA_OPENSSL=OFF"
elif [ -n "${ONE_CORE_TARGET:-}" ]; then
  T=$ONE_CORE_TARGET; GPU="-DGGML_NATIVE=OFF -DGGML_OPENMP=OFF -DGGML_BACKEND_DL=ON -DGGML_CPU_ALL_VARIANTS=ON"
  # Windows on ARM has no such set in ggml: one build for armv8.7, as llama.cpp's own Windows ARM release (Snapdragon X).
  [ "${T%%-*}" != aarch64 ] || GPU="-DGGML_NATIVE=OFF -DGGML_OPENMP=OFF -DGGML_CPU_ARM_ARCH=armv8.7-a"
  X="-DCMAKE_SYSTEM_NAME=Windows -DCMAKE_SYSTEM_PROCESSOR=${T%%-*} -DCMAKE_C_COMPILER=$T-clang -DCMAKE_CXX_COMPILER=$T-clang++ -DCMAKE_RC_COMPILER=$T-windres -DCMAKE_FIND_ROOT_PATH_MODE_PROGRAM=NEVER"
fi
D="${X:-} -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=ON -DCMAKE_PREFIX_PATH=$P -DCMAKE_INSTALL_RPATH=$P/lib${RUN:-} -DCMAKE_BUILD_RPATH=$P/lib${RUN:-}"
F="-DGGML_MAX_NAME=160"
# The engines must read the core's own headers: a ggml from Homebrew or the system would otherwise come first.
E="$F -I$P/include"
# Windows 10 or later, and two C++ headers that MSVC and GCC pull in by themselves but llvm-mingw does not.
XX=; [ -z "${ONE_CORE_TARGET:-}" ] || [ "$ONE_CORE_TARGET" = android ] || { E="$E -D_WIN32_WINNT=0x0A00 -DWINVER=0x0A00"; XX=" -include algorithm -include cstdlib"; }
# rsync by contents: unchanged files keep their time, so a rebuild compiles only what changed.
step(){ local n=$1; shift; "$@" > $O/$n.log 2>&1 || { echo "FAILED $n"; grep -E "error|Error" -A3 $O/$n.log | head -20; return 1; }; echo "ok $n $(date +%T)"; }
mkdir -p $O/core-src; if command -v rsync >/dev/null; then rsync -rlpc --delete --exclude=.git --exclude=ggml.pc.in ${CORE_SRC:-$L_SRC/ggml}/ $O/core-src/; else rm -rf $O/core-src; cp -r ${CORE_SRC:-$L_SRC/ggml} $O/core-src; fi; [ -f $O/core-src/ggml.pc.in ] || cp $R/one-core/ggml.pc.in $O/core-src/
step core-cfg $J cmake -S $O/core-src -B $O/core $D -DCMAKE_C_FLAGS=$F -DCMAKE_CXX_FLAGS=$F $GPU -DGGML_BUILD_TESTS=OFF -DGGML_BUILD_EXAMPLES=OFF -DCMAKE_INSTALL_PREFIX=$P
step core $J cmake --build $O/core -j ${JOBS:-6}
step core-install cmake --install $O/core
step whisper-cfg $J cmake -S $R/whisper-one -B $O/whisper $D "-DCMAKE_C_FLAGS=$E" "-DCMAKE_CXX_FLAGS=$E$XX" -DWHISPER_USE_SYSTEM_GGML=ON -DWHISPER_BUILD_TESTS=OFF && step whisper $J cmake --build $O/whisper -j ${JOBS:-6} || W=1
step sd-cfg $J cmake -S $R/stable-diffusion.cpp -B $O/sd $D "-DCMAKE_C_FLAGS=$E" "-DCMAKE_CXX_FLAGS=$E$XX" -DSD_USE_SYSTEM_GGML=ON ${SD_EXT:--DSD_USE_UPSTREAM_GGML=ON} -DSD_BUILD_SHARED_LIBS=ON && step sd $J cmake --build $O/sd -j ${JOBS:-6} || S=1
step llama-cfg $J cmake -S $L_SRC -B $O/llama $D "-DCMAKE_C_FLAGS=$E" "-DCMAKE_CXX_FLAGS=$E$XX" -DLLAMA_USE_SYSTEM_GGML=ON -DLLAMA_BUILD_TESTS=OFF -DLLAMA_BUILD_EXAMPLES=OFF && step llama $J cmake --build $O/llama -j ${JOBS:-6} --target llama-server llama-bench || L=1
# stable-diffusion.cpp sets its own library folder on a Mac and drops ours; add the core's back.
if [ "$(uname)" = Darwin ] && [ -z "${S:-}" ]; then for b in $O/sd/bin/*; do
  if file -b "$b" | grep -q Mach-O && ! otool -l "$b" | grep -q "path $P/lib "; then install_name_tool -add_rpath "$P/lib" "$b"; fi
done; fi
echo "failed: whisper=${W:-0} sd=${S:-0} llama=${L:-0}"
[ -z "${W:-}${S:-}${L:-}" ]

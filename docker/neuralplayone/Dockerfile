# Neural Play One: PS5 Remote Play (chiaki-ng's libchiaki) + DLSS 5 neural rendering (opendlss-nr-client)
# + NVENC, served to the browser over WebRTC (libdatachannel), or WebSocket/WebCodecs when UDP can't get through.
# The NVIDIA NR weights are NOT in this image: the app extracts them on first start from NVIDIA's
# official RTX Remix release (see fetch-model.sh).
FROM ubuntu:24.04 AS build
ARG DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
      git curl unzip ca-certificates clang libc++-dev libc++abi-dev cmake ninja-build pkg-config python3 \
      python3-protobuf protobuf-compiler libssl-dev libopus-dev libjson-c-dev libcurl4-openssl-dev \
      libminiupnpc-dev libevent-dev libnghttp2-dev libavcodec-dev libavformat-dev libswscale-dev libavutil-dev \
    && rm -rf /var/lib/apt/lists/*

# DLSS 5 NR native client, pinned (MIT).
ARG ONR_COMMIT=2bf94b1c03855ef08479b07d708d6f3c7e8635ed
WORKDIR /src
RUN git clone -q https://github.com/AirDryingFish/opendlss-nr-client.git onr && git -C onr checkout -q ${ONR_COMMIT} \
 && git clone -q https://github.com/KhronosGroup/Vulkan-Headers.git deps/Vulkan-Headers \
 && git -C deps/Vulkan-Headers checkout -q 6802bb4733b63ed5efd3adb308a6c885ef180ea1 \
 && git clone -q https://github.com/zeux/volk.git deps/volk && git -C deps/volk checkout -q 776893306c5d3b22b6185b5d4a258b81d94572bf \
 && curl -fsSL https://github.com/KhronosGroup/glslang/releases/download/16.6.0/glslang-16.6.0-linux-x86_64-release.zip -o /tmp/glslang.zip \
 && echo "a3fc4f083b1793eb53e55fa3577ac9649ffbe0340715e30d116290fb5382393f  /tmp/glslang.zip" | sha256sum -c - \
 && mkdir -p deps/glslang && unzip -q /tmp/glslang.zip -d deps/glslang && rm /tmp/glslang.zip \
 && mkdir -p onr/tools && for n in Vulkan-Headers volk glslang; do ln -s /src/deps/$n onr/tools/$n; done \
 && cd onr && python3 scripts/linux/generate.py shaders && python3 scripts/linux/generate.py ptx

# libchiaki, pinned (AGPL-3.0). PS5 firmware 14.x answers with lower-case HTTP headers (rp-nonce,
# rp-application-reason): match header names case-insensitively, or every session request fails as "unknown".
# The UDP socket asked for a 100 KB receive buffer (the protocol window); ask for 4 MB and let the kernel
# cap it at net.core.rmem_max (twice what it was on the One), so a keyframe burst is not dropped.
ARG CHIAKI_COMMIT=43728af2
RUN git clone -q --recursive https://github.com/streetpea/chiaki-ng.git chiaki && cd chiaki && git checkout -q ${CHIAKI_COMMIT} \
 && git submodule update -q --init --recursive \
 && for f in lib/src/session.c lib/src/ctrl.c lib/src/discovery.c lib/src/regist.c; do \
      sed -i 's/strcmp(header->key,/strcasecmp(header->key,/g' $f; \
      grep -q '#include <strings.h>' $f || sed -i '0,/#include/s//#include <strings.h>\n#include/' $f; done \
 && sed -i 's/const int rcvbuf_val = takion->a_rwnd;/const int rcvbuf_val = 4 << 20;/' lib/src/takion.c \
 && test $(grep -c 'rcvbuf_val = 4 << 20' lib/src/takion.c) = 2 \
 && cmake -S . -B build -G Ninja -DCMAKE_BUILD_TYPE=Release -DCHIAKI_ENABLE_TESTS=OFF -DCHIAKI_ENABLE_CLI=OFF \
      -DCHIAKI_ENABLE_GUI=OFF -DCHIAKI_ENABLE_STEAM_SHORTCUT=OFF -DCHIAKI_GUI_ENABLE_SDL_GAMECONTROLLER=OFF \
      -DCHIAKI_ENABLE_STEAMDECK_NATIVE=OFF -DCHIAKI_ENABLE_SETSU=OFF -DCHIAKI_ENABLE_RUDP=OFF \
 && ninja -C build

RUN apt-get update && apt-get install -y --no-install-recommends zlib1g-dev && rm -rf /var/lib/apt/lists/*

# libdatachannel, pinned (MPL-2.0): WebRTC media tracks. Built with clang and libc++ like the core, whose
# C++ API it is; its own dependencies (libjuice, usrsctp, libsrtp) are linked into the shared library.
ARG LDC_TAG=v0.24.9
RUN git clone -q --depth 1 --branch ${LDC_TAG} --recurse-submodules --shallow-submodules \
      https://github.com/paullouisageneau/libdatachannel.git ldc \
 && cmake -S ldc -B ldc/build -G Ninja -DCMAKE_BUILD_TYPE=Release -DCMAKE_C_COMPILER=clang -DCMAKE_CXX_COMPILER=clang++ \
      -DCMAKE_CXX_FLAGS=-stdlib=libc++ -DCMAKE_SHARED_LINKER_FLAGS=-stdlib=libc++ \
      -DNO_EXAMPLES=ON -DNO_TESTS=ON -DNO_WEBSOCKET=ON \
 && ninja -C ldc/build datachannel

COPY core /src/core
RUN O=/src/onr C=/src/chiaki B=/src/chiaki/build \
 && clang -O2 -c -DVK_NO_PROTOTYPES -DVK_ENABLE_BETA_EXTENSIONS -I$O/tools/Vulkan-Headers/include $O/tools/volk/volk.c -o /tmp/volk.o \
 && clang++ -std=c++20 -O2 -stdlib=libc++ -DVK_NO_PROTOTYPES -DVK_ENABLE_BETA_EXTENSIONS \
      -I$O/tools/Vulkan-Headers/include -I$O/tools/volk -I$O/src -I$O/demo -I/src/core -I$C/lib/include -I$B/lib/include \
      -I/src/ldc/include /src/core/rpnr_core.cpp /src/core/rtc_out.cpp /src/core/live_nr.cpp \
      $O/src/vk_context.cpp $O/src/kernels.cpp $O/src/nr_graph.cpp $O/src/nr_model.cpp $O/src/reference.cpp /tmp/volk.o \
      $B/lib/libchiaki.a $B/third-party/nanopb/libprotobuf-nanopb.a $B/third-party/libjerasure.a $B/third-party/libgf_complete.a \
      $(ls $B/third-party/curl/lib/libcurl.a 2>/dev/null) \
      -lavformat -lavcodec -lswscale -lavutil -lssl -lcrypto -lopus -ljson-c -lminiupnpc -levent -lnghttp2 -lz -ldl -lpthread -rdynamic \
      -L/src/ldc/build -ldatachannel -Wl,-rpath,/opt/rpnr/lib \
      -o /src/rpnr-core \
 && $O/tools/glslang/bin/glslang -V --target-env vulkan1.3 /src/core/live_yuv.comp -o $O/build/data/shaders/live_yuv.comp.spv \
 && mkdir -p /out/bin /out/lib /out/data /out/model-scripts && cp -P /src/ldc/build/libdatachannel.so* /out/lib/ \
 && cp /src/rpnr-core /out/bin/ && cp -r $O/build/shaders $O/build/ptx /out/ && cp -r $O/build/data/shaders /out/data/ \
 && cp -r $O/scripts/model/. /out/model-scripts/

FROM ubuntu:24.04
ARG DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
      libavcodec60 libavformat60 libswscale7 libavutil58 libc++1 libc++abi1 libopus0 libjson-c5 libminiupnpc17 \
      libevent-2.1-7t64 libnghttp2-14 libssl3t64 libvulkan1 libegl1 libgl1 libglx0 \
      nodejs npm ca-certificates curl unzip \
    && rm -rf /var/lib/apt/lists/*
COPY --from=build /out /opt/rpnr
COPY web /opt/rpnr/web
COPY fetch-model.sh /opt/rpnr/fetch-model.sh
RUN cd /opt/rpnr/web && npm install --omit=dev --no-audit --no-fund ws@8.18.0 && npm cache clean --force \
 && chmod +x /opt/rpnr/fetch-model.sh
ENV RPNR_CORE=/opt/rpnr/bin/rpnr-core NR_KERNEL_DIR=/opt/rpnr/shaders NR_SHADER_DIR=/opt/rpnr/data/shaders \
    NR_MODEL_DIR=/models/nr DATA_DIR=/data PORT=8080 \
    NVIDIA_DRIVER_CAPABILITIES=all
EXPOSE 8080
WORKDIR /opt/rpnr/web
CMD ["node", "server.mjs"]

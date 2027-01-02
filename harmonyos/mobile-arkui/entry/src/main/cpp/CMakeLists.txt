cmake_minimum_required(VERSION 3.5.0)
project(folia_native)

set(NATIVERENDER_ROOT_PATH ${CMAKE_CURRENT_SOURCE_DIR})

include_directories(${NATIVERENDER_ROOT_PATH}
                    ${NATIVERENDER_ROOT_PATH}/include)

add_library(folia_native SHARED folia_native_napi.cpp ohos_usb_dac_mobile.cpp folia_sonora_uac.cpp)
target_compile_features(folia_native PRIVATE cxx_std_17)
target_link_options(folia_native PRIVATE
    -static-libstdc++
    -Wl,-rpath-link,${CMAKE_CURRENT_SOURCE_DIR}/../../../libs/arm64-v8a
    -Wl,--export-dynamic
    -Wl,--undefined=_ZNSt4__n18to_charsEPcS0_f
    -Wl,--undefined=_ZNSt4__n18to_charsEPcS0_d)
target_link_libraries(folia_native PUBLIC
    ${CMAKE_CURRENT_SOURCE_DIR}/../../../libs/arm64-v8a/libmpv.so
    libohaudio.so
    libace_napi.z.so
    libhilog_ndk.z.so
    dl)

# Example BUILD file for the glisten rules.

load("//tools:defs.bzl", "cc_library")

package(default_visibility = ["//visibility:public"])

cc_library(
    name = "glisten",
    srcs = glob(["src/**/*.cc"], exclude = ["src/legacy/**"]),
    hdrs = glob(["include/**/*.h"]),
    copts = select({
        "//conditions:default": ["-O2"],
        ":debug": ["-O0", "-g"],
    }) + ["-std=c++20"],
    deps = [
        "//lib/base",
        "//lib/util:strings",
    ],
)

exports_files(["tools/bundle.sh"])

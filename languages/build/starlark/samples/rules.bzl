"""Starlark rules and helpers for Bazel."""

load("//rules:providers.bzl", "BuildInfo")

DEFAULT_COPTS = ["-O2", "-Wall"]

def _impl(ctx):
    args = ctx.actions.args()
    for src in ctx.files.srcs:
        if src.extension not in ("cc", "cpp", "h"):
            continue
        args.add(src.path)
    return [BuildInfo(files = depset(ctx.files.srcs))]

def make_rule(
        name,
        srcs = [],
        *,
        visibility = None,
        **kwargs):
    return rule(
        implementation = _impl,
        attrs = {"srcs": attr.label_list(allow_empty = True)},
        copts = DEFAULT_COPTS,
        outputs = {"out": "%{name}.txt"},
        executable = False,
        **kwargs,
    )

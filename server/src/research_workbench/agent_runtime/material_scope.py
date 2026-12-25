"""Ordinary turns can only narrow the verified reservation snapshot."""


def turn_scope(state, origin):
    """Keep exact selections separate from independently authorized search hits."""
    excluded = set(state.excluded_file_ids)
    refs, metadata = [], []
    for chip in state.references:
        if chip.get("fileId") in excluded:
            continue
        if chip["kind"] == "project":
            metadata.append(chip["label"])
        else:
            refs.append(chip)
    bounded = any(c.get("page") or c.get("locationId") or c["kind"] == "section" for c in refs)
    return dict(
        origin=origin,
        references=refs,
        excluded=tuple(sorted(excluded)),
        skip_history=bool(bounded or excluded),
        metadata=metadata,
    )


def restrict_plan(state, plan):
    scope = getattr(state, "material_scope", None)
    if not scope:
        return
    plan["sources"] = [s for s in plan["sources"] if s["tool"] not in plan["excluded"]]
    plan["warnings"].extend(scope["metadata"])
    if scope["excluded"]:
        plan["warnings"].append("已按要求排除本轮指定资料及历史摘录。")

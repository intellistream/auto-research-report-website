"""Fit ordinary selected files, authorized history and retrieval into the wire budget."""

import hashlib
import json
from collections import deque
from dataclasses import asdict, replace
from itertools import zip_longest
from time import perf_counter

from ..local_files.context_selection import excerpt_files, indexed_ranked_segments
from ..local_files.model_context import without_duplicate_coverage
from .context_plan import ContextPlanExceeded
from .context_work import check_cancelled
from .sse import fail

ROW_KEYS = {"hits", "results", "notes", "items"}


def optional_rows(value):
    """Keep lane status/coverage even when only some atomic candidates fit."""
    slots = []

    def visit(item, path=()):
        if isinstance(item, dict):
            result = {}
            for key, child in item.items():
                here = (*path, key)
                if (
                    key in ROW_KEYS
                    and isinstance(child, list)
                    and child
                    and all(isinstance(row, dict) for row in child)
                ):
                    slots.append((here, child))
                    result[key] = []
                else:
                    result[key] = visit(child, here)
            return result
        if isinstance(item, list):
            return [visit(child, (*path, i)) for i, child in enumerate(item)]
        return item

    return visit(value), slots


def file_request(
    client,
    context,
    query,
    files,
    required,
    optional,
    assemble,
    fits,
    *,
    limit,
    plan,
    preflight,
    started,
):
    from .answer_context import _without_duplicate_hits, encode_request, request_cache_key
    from .answer_llm import AnswerLLMError
    from .conversation_history import conversation_history, planned_conversation_turns

    service, state = context.runtime.service, context.state
    required = dict(required)
    required.pop("selectedFiles", None)
    optional = dict(optional)
    optional.pop("selectedFiles", None)
    optional = without_duplicate_coverage(optional, {f["fileId"] for f in files})
    skeleton, slots = optional_rows(optional)
    if slots:
        skeleton["truncated"] = True
    hits = [row for _, items in slots for row in items if row.get("resourceId")]
    ranked, mode = indexed_ranked_segments(files, query, state, hits)
    original_files = files
    complete = all(
        f.get("contextStats", {}).get("totalSegments", len(f["segments"])) == len(f["segments"])
        for f in files
    )
    history, dependencies, all_turns, chosen_turns = [], [], (), ()
    causes = []

    def encode(messages):
        try:
            return encode_request(client, messages)
        except AnswerLLMError:
            return b""

    def data_for(selection, evidence):
        sent_ids = {s["resourceId"] for f in selection for s in f["segments"]}
        data = dict(
            _without_duplicate_hits(evidence, sent_ids, omit_history=True),
            **required,
            selectedFiles=selection,
        )
        return without_duplicate_coverage(data, {f["fileId"] for f in selection})

    # Determine usable history from live ACLs and its real encoded size, never a
    # fixed reserve. Trial histories do not acquire durable send dependencies.
    baseline = data_for([], skeleton)
    base_messages, _, base_wire = assemble(baseline)
    if not fits(base_messages, base_wire, limit):
        raise fail("local_file_context_too_large")
    if plan is None:
        history, dependencies = conversation_history(
            service,
            state,
            max_turns=client.config.history_max_turns,
            max_tokens=client.config.history_max_tokens,
            max_bytes=max(0, limit - len(base_wire)),
            register=False,
            with_sources=True,
        )
    else:
        all_turns = (
            planned_conversation_turns(service, state, max_turns=client.config.history_max_turns)
            if client.config.history_max_tokens
            else ()
        )
        try:
            initial = plan.history(
                base_messages, all_turns, encode, max_tokens=client.config.history_max_tokens
            )
        except ContextPlanExceeded:
            raise fail("local_file_context_too_large") from None
        chosen_turns = initial.turns
        causes.extend(initial.summary.reasons)
        history = [m for turn in chosen_turns for m in turn.messages]

    def trial(selection, evidence, *, provisional=True):
        data = data_for(selection, evidence)
        messages, registry, wire = assemble(data, provisional=provisional, history=history)
        return selection, data, messages, registry, wire

    def selection(entries):
        chosen = excerpt_files(files, entries, mode)
        # A whole selected file does not need excerpt metadata. This also keeps
        # exact byte-boundary decisions identical to the full-file trial.
        originals = {f["fileId"]: f for f in files}
        return [
            originals[f["fileId"]]
            if len(f["segments"]) == len(originals[f["fileId"]]["segments"])
            and originals[f["fileId"]]
            .get("contextStats", {})
            .get("totalSegments", len(f["segments"]))
            == len(f["segments"])
            else f
            for f in chosen
        ]

    full_files = files if complete else selection(ranked)
    full = trial(full_files, optional)
    # A file-only preflight has no separate retrieval or selection to resolve.
    # Reuse this trial locally, never across calls or for final validation.
    file_preflight = preflight and not optional and not required
    file_only = full if file_preflight else trial(full_files, skeleton)
    overflow = not complete or not fits(file_only[2], file_only[4], limit)
    state.selected_context_overflow = overflow
    if fits(full[2], full[4], limit):
        accepted = full
    else:
        causes.append("evidence_excerpts")
        fixed_files = full_files if not overflow else None
        minimum_entries = []
        if fixed_files is None:
            # A short feasible leaf is a floor, not a lock on the ranking. It
            # prevents one oversized seed from excluding its whole document.
            for fi, file in enumerate(files):
                choices = [entry for entry in ranked if entry[0] == fi]
                if not choices:
                    raise fail("local_file_context_too_large")
                minimum_entries.append(
                    min(
                        choices,
                        key=lambda e: len(
                            json.dumps(file["segments"][e[1]]["text"], ensure_ascii=False).encode()
                        ),
                    )
                )
            original_history = history
            while True:
                minimum = trial(selection(minimum_entries), skeleton)
                if fits(minimum[2], minimum[4], limit):
                    break
                if not history:
                    raise fail("local_file_context_too_large")
                if plan is not None:
                    chosen_turns = chosen_turns[1:]
                    history = [m for turn in chosen_turns for m in turn.messages]
                else:
                    count = next(
                        (i for i, m in enumerate(history[1:], 1) if m["role"] == "user"),
                        len(history),
                    )
                    history, dependencies = history[count:], dependencies[count:]
                causes.append("history_for_selected_files")
            # Evicting unusably large history may make the complete file fit.
            if not file_preflight or history is not original_history:
                file_only = trial(full_files, skeleton)
            if complete and fits(file_only[2], file_only[4], limit):
                fixed_files = full_files
        else:
            minimum = file_only

        queues = []
        if fixed_files is None:
            for fi in range(len(files)):
                queues.append(deque(("file", entry) for entry in ranked if entry[0] == fi))
        selected_ids = {s["resourceId"] for f in files for s in f["segments"]}
        for path, items in slots:
            queues.append(
                deque(
                    ("row", (path, row))
                    for row in items
                    if row.get("resourceId") not in selected_ids
                )
            )
        units = [unit for batch in zip_longest(*queues) for unit in batch if unit is not None]

        def packed(chosen_units):
            entries = [value for kind, value in chosen_units if kind == "file"]
            chosen_files = fixed_files if fixed_files is not None else selection(entries)
            evidence = json.loads(json.dumps(skeleton, ensure_ascii=False))
            for kind, value in chosen_units:
                if kind == "row":
                    path, row = value
                    container = evidence
                    for key in path:
                        container = container[key]
                    container.append(row)
            if slots or len(chosen_units) < len(units):
                evidence["truncated"] = bool(
                    optional.get("truncated") or len(chosen_units) < len(units)
                )
            return trial(chosen_files, evidence)

        accepted = file_only if fixed_files is not None else minimum
        chosen_units = (
            [] if fixed_files is not None else [("file", entry) for entry in minimum_entries]
        )
        lo, hi = 0, len(units)
        accepted_count = 0
        while lo <= hi:
            check_cancelled(state)
            mid = (lo + hi) // 2
            candidate = packed(units[:mid])
            if len(candidate[0]) != len(files):
                lo = mid + 1
            elif fits(candidate[2], candidate[4], limit):
                accepted, accepted_count = candidate, mid
                chosen_units = units[:mid]
                lo = mid + 1
            else:
                hi = mid - 1
        # Do not let one indivisible large candidate lock out small later
        # passages or another source. Inspect the entire remaining authorized
        # list with a cheap encoded lower bound before doing another trial.
        for unit in units[accepted_count:]:
            check_cancelled(state)
            if unit in chosen_units:
                continue
            kind, value = unit
            text = (
                files[value[0]]["segments"][value[1]]["text"]
                if kind == "file"
                else value[1].get("text", value[1].get("excerpt", ""))
            )
            lower_bound = (
                len(json.dumps(json.dumps(text, ensure_ascii=False), ensure_ascii=False).encode())
                - 6
            )
            if lower_bound > limit - len(accepted[4]):
                continue
            candidate = packed([*chosen_units, unit])
            if len(candidate[0]) == len(files) and fits(candidate[2], candidate[4], limit):
                accepted = candidate
                chosen_units.append(unit)
    files, data, messages, registry, wire = accepted
    state.selected_context_overflow = any(
        f.get("contextStats", {}).get("totalSegments", len(f["segments"])) > len(f["segments"])
        for f in files
    )
    if preflight:
        state.preflight_assembly_ms = round((perf_counter() - started) * 1000, 3)
        # Cache complete immutable input only. Retrieval and later live history
        # can change the final selection; preflight never freezes a prefix.
        state.prepared_local_context = (
            request_cache_key(client, query, getattr(state, "answer_policy", None)),
            getattr(state, "full_file_context_bytes", None)
            or json.dumps(original_files, ensure_ascii=False, separators=(",", ":")).encode(),
            0,
        )
        return messages, registry, wire

    validation_started = perf_counter()
    messages, registry, wire = assemble(data, provisional=False, history=history)
    validation_ms = round((perf_counter() - validation_started) * 1000, 3)
    summary = None
    if plan is not None:
        without_history = [messages[0], messages[-1]]
        final = plan.history(
            without_history,
            chosen_turns,
            encode,
            max_tokens=client.config.history_max_tokens,
            reasons=causes,
        )
        messages, wire = list(final.messages), final.encoded
        summary = replace(
            final.summary,
            trimmed_turns=len(all_turns) - len(final.turns),
            compressed_turns=sum(
                a.messages != b.messages
                for a, b in zip(all_turns[-len(final.turns) :], final.turns)
            )
            if final.turns
            else 0,
        )
        for turn in final.turns:
            service.track_sources(state, turn.source_refs, turn.retained_refs)
    else:
        for refs, retained in dependencies:
            service.track_sources(state, refs, retained)
    service.verify_sources(state, state.source_ids)
    if not fits(messages, wire, limit):
        raise fail("local_file_context_too_large")
    state.answer_source_catalog = registry
    _, _, no_history = assemble(data)
    reserved = len(wire) - len(no_history)
    actual = sum(len(f["segments"]) for f in files)
    service.journal.update_metadata(
        state.owner_user_id,
        state.turn_id,
        selectedFileVersions=[
            dict(
                fileId=f["fileId"],
                parseVersion=f["parseVersion"],
                segmentCount=len(f["segments"]),
                locationIds=[s["locationId"] for s in f["segments"]],
                **({"selection": f["selection"]} if f.get("selection") else {}),
                contentSha256=hashlib.sha256(
                    json.dumps(f["segments"], ensure_ascii=False, sort_keys=True).encode()
                ).hexdigest(),
            )
            for f in files
        ],
        answerSourceCatalog=[dict(sourceId=k, **v) for k, v in registry.items()],
        answerContext=dict(
            fileCount=len(files),
            locationCount=actual,
            totalLocationCount=sum(
                f.get("contextStats", {}).get("totalSegments", len(f["segments"])) for f in files
            ),
            selectionMode=next((f["selection"]["mode"] for f in files if "selection" in f), "full"),
            inputBytes=len(wire),
            inputTokensUpperBound=len(wire) + 1024
            if summary is None
            else summary.estimated_input_tokens,
            tokenCounting="utf8-byte-upper-bound-plus-1024-framing"
            if summary is None
            else summary.token_counting,
            contextWindowTokens=client.config.context_window_tokens,
            outputReserveTokens=client.config.max_tokens,
            evidenceBudgetBytes=limit - reserved,
            historyReservedBytes=reserved,
            historyMessages=len(history),
            sourceCount=len(registry),
            assemblyMs=round((perf_counter() - started) * 1000, 3),
            preflightMs=getattr(state, "preflight_assembly_ms", 0),
            citationValidationMs=validation_ms,
            requestSha256=hashlib.sha256(wire).hexdigest(),
            **({"contextPlan": asdict(summary)} if summary is not None else {}),
        ),
    )
    return messages, registry, wire

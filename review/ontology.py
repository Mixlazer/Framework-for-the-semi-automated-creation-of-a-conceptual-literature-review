"""Corpus-local ontology validation and relation signatures for reviewed graphs."""

import re
from collections import defaultdict

from .store import dumps

FIELDS = ("subject", "subjectType", "relation", "object", "objectType")


def typed_triplet(row):
    if not isinstance(row, dict):
        return None
    triple = {key: row.get(key) for key in FIELDS}
    if all(isinstance(value, str) and 0 < len(value.strip()) <= 140 for value in triple.values()):
        return {key: value.strip() for key, value in triple.items()}
    return None


def argument_profiles(claims):
    profiles = defaultdict(lambda: defaultdict(int))
    for claim in claims:
        if triple := claim.get("triple"):
            relation = triple["relation"].casefold()
            profiles[triple["subjectType"]]["subject: " + relation] += 1
            profiles[triple["objectType"]]["object: " + relation] += 1
    return profiles


def slug(value):
    return value if isinstance(value, str) and re.fullmatch(r"[a-z0-9][a-z0-9-]{0,60}", value) else ""


def records(value):
    return [row for row in value[:80] if isinstance(row, dict)] if isinstance(value, list) else []


def proposed_types(value):
    result = {}
    for row in records(value)[:24]:
        ident, label = slug(row.get("id")), row.get("label")
        if ident and isinstance(label, str) and label.strip():
            result.setdefault(
                ident, {"id": ident, "label": label.strip()[:140], "parent": slug(row.get("parent"))}
            )
    return result


def finish_ontology(review, audit):
    approved = audit.get("types")
    approved = {slug(value) for value in approved} if isinstance(approved, list) else set()
    types = {row["id"]: row for row in review.pop("types", []) if row["id"] in approved}
    pairs = {(slug(row.get("child")), slug(row.get("parent"))) for row in records(audit.get("parents"))}
    parents = {}

    def lineage(ident):
        path = [ident]
        while path[-1] in parents:
            path.append(parents[path[-1]])
        return path

    for ident, row in sorted(types.items()):
        parent = row["parent"]
        if parent in types and (ident, parent) in pairs and ident not in lineage(parent):
            parents[ident] = parent

    entity_types = {}
    for concept in review["concepts"]:
        ident = concept.get("classId")
        if ident in types:
            entity_types[concept["id"]] = lineage(ident)
        else:
            concept.pop("classId", None)
    review["edges"] = [
        edge
        for edge in review["edges"]
        if not edge.get("predicate") or (edge["source"] in entity_types and edge["target"] in entity_types)
    ]
    if not entity_types:
        return

    groups, totals = defaultdict(list), defaultdict(int)
    for edge in review["edges"]:
        a, b = entity_types.get(edge["source"]), entity_types.get(edge["target"])
        predicate = edge.get("predicate")
        if predicate and a and b:
            groups[predicate, a[-1], b[-1]].append((a, b, edge["label"]))
            totals[predicate] += 1

    def common(paths):
        return next(ident for ident in paths[0] if all(ident in path for path in paths[1:]))

    review["ontology"] = {
        "types": [{**row, "parent": parents.get(ident)} for ident, row in types.items()],
        "signatures": [
            {
                "predicate": predicate,
                "label": group[0][2],
                "domain": common([row[0] for row in group]),
                "range": common([row[1] for row in group]),
                "support": len(group),
                "confidence": len(group) / totals[predicate],
            }
            for (predicate, _, _), group in groups.items()
        ],
    }


def ontology_markdown(review, ru):
    ontology = review.get("ontology")
    if not ontology or review.get("stale"):
        return []
    data = {
        **ontology,
        "entities": [
            {key: concept[key] for key in ("id", "title", "classId")}
            for concept in review["concepts"]
            if concept.get("classId")
        ],
        "relations": [edge for edge in review["edges"] if edge.get("predicate")],
    }
    return ["## " + ("Онтология" if ru else "Ontology"), "", "```json", dumps(data), "```", ""]

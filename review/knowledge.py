"""Evidence validation, review generation and graph-assisted retrieval."""

import math
import re
import unicodedata
from collections import Counter, defaultdict
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from difflib import SequenceMatcher
from itertools import zip_longest
from time import monotonic

from . import providers, sources
from .embeddings import MODELS as EMBEDDERS
from .embeddings import embed
from .ontology import (
    argument_profiles,
    finish_ontology,
    ontology_markdown,
    proposed_types,
    slug,
    typed_triplet,
)

SEMANTIC_FLOORS = {"e5": 0.55, "minilm": 0.25, "frida": 0.15}

COMMON = {
    "the",
    "and",
    "of",
    "for",
    "from",
    "with",
    "into",
    "about",
    "are",
    "is",
    "does",
    "how",
    "what",
    "when",
    "which",
    "this",
    "that",
    "in",
    "on",
    "can",
    "will",
    "to",
    "и",
    "в",
    "на",
    "за",
    "как",
    "когда",
    "что",
    "для",
    "или",
    "из",
    "по",
    "это",
    "где",
    "какие",
    "такой",
    "можно",
    "ли",
    "чем",
    "при",
    "от",
    "у",
    "об",
    "о",
    "не",
    "до",
}
WORD = re.compile(r"[^\W_]+", re.UNICODE)
SYNTHESIS_GROUP = 10  # Small default for local context windows.

PROMPTS = {
    "plan": """Emit {"queries":["English query", ...]}. Return up to three short bibliographic queries using distinct terminology for this topic. Preserve terminology relevant to the research question.""",
    "rank": """Rank bibliographic candidates against the project question, starting with the most relevant. Emit {"papers":[{"id":"known ID","summary":"one bounded sentence based on provided metadata","reason":"how it relates and any uncertainty","relevance":0.0}]}. Include only listed IDs, never invent a title, result or reference. If all you see is a title, describe the apparent subject and mark uncertainty.""",
    "extract": """Read every supplied block of this part of the full paper. Extract all distinct, auditable, concept-bearing claims relevant to the project question. There is no per-paper quota. Ignore bibliography entries, running headers and unrelated material. Return compact JSON. Use one concise sentence per interpretation and short, precise qualifiers. Do not repeat the quote in the interpretation. Never infer a finding just from a cited title. Look for definitions, operating principles, named phenomena, measurement choices and scope conditions across the paper. Prefer complementary evidence over repeated headline results. Emit {"claims":[{"block":"provided block ID","quote":"verbatim continuous excerpt in its original language, 4 to 25 words","claim":"bounded interpretation in the requested language","limits":"conditions or uncertainty","type":"finding|hypothesis|definition","terms":["precise localized concept grounded in this claim"]}]}. Preserve numerical denominators, comparisons and qualifications. If no claim is supported return an empty list.""",
    "verify": """Read each quote in its supplied source block. Independently check whether the statement is supported in context and whether the conditions were kept. Emit {"verdicts":[{"id":"known ID","status":"supported|uncertain|rejected","reason":"brief rationale","terms":["exact supported term from this input claim"]}]}. Check each proposed term independently and copy only grounded terms. Leave terms empty if none. Use uncertain if the source cannot justify the scope; do not infer missing results.""",
    "synthesize": """Build a conceptual review from the verified claims. Invert the supplied termIndex into a reader’s guide, not one answer to the project question. Compare meanings across papers. Use their complementary evidence to explain the same concept once, preserving conflicting definitions and differences in scope. Examine every claim, including claims without term labels. Distinguish the phenomenon, methods, mechanisms, measurements, alternatives and boundary conditions where they carry different meanings. Develop each definable idea as a separate entry, even when grounded in a single paper. Consolidate actual synonyms as aliases. There is no target count. Skip generic terms and labels without enough evidence for a definition. Emit {"title":"localized title","intro":"careful synthesis","types":[{"id":"class slug","label":"localized type","parent":null}],"concepts":[{"id":"stable ASCII slug","title":"localized term","definition":"clear self-contained definition","detail":"explanation grounded in the cited claims","nuance":"distinctions and limits","classId":"class slug","aliases":["recognizable equivalents"],"claims":["known claim ID"]}],"edges":[{"source":"concept ID","target":"concept ID","predicate":"relation slug","label":"localized relation","claims":["known typed claim ID"]}]}. Write for a curious reader who has not read the papers. In definition, use two or three natural sentences to explain what the term means and why it matters for this question. In detail, add a new fact from the cited claims. Explain a mechanism step by step if supported. When only results are available, illustrate the definition with a reported outcome, naming the task, measurement and comparator where given. Keep numerical differences distinct from absolute scores. Read the three paragraphs as one text. Cut repeated statements, generic lead-ins and commentary about the writing or the abstract. In nuance, contrast supported readings, scope conditions or a nearby concept. Aim for 80-140 words across all three fields where the evidence allows. Cite all supporting claim IDs on that concept. Never add unsupported detail, analogies or examples. Omit an optional paragraph if the claims cannot support it. Avoid repeated paraphrases and undefined jargon. For each relevant verified triple, cite its claim on both endpoint concepts and its edge. Distinguish observed effects, hypotheses and conflicting results. Preserve evidence scope. Do not invent facts or citations.""",
    "reconcile": """Compare the audited entries from different parts of the corpus. Return {"groups":[{"ids":["preferred existing entry ID","equivalent existing ID"]}]}. Group only true synonyms, translations and abbreviations whose definitions agree. Prefer the most informative entry first. Distinct scopes, contradictory meanings, broader or narrower ideas, related methods and homonyms must stay separate. Do not combine on spelling alone. Omit uncertain matches, use each ID at most once. Return an empty groups list if none match.""",
    "audit": """Review the synthesized concepts and relationship labels against the provided evidence and its limits. Check the definition, detail and nuance against each concept's own cited claims. The claims table is keyed by ID; each concept cites it through claims. Include an ID in concepts only if every paragraph is supported. If an optional paragraph fails, explicitly approve the definition alone in definitionsOnly only when the complete definition, term, aliases and any class assignment are supported. Reject all other entries. Return {"concepts":["fully supported concept ID"],"definitionsOnly":["ID approved without detail or nuance"],"types":["approved class slug"],"parents":[{"child":"class slug","parent":"immediate superclass slug"}],"edges":[{"source":"supported source ID","target":"supported target ID","predicate":"exact predicate slug"}],"intro":"supported synthesis only"}. For each supported edge, copy the identifiers including predicate from the provided edge. Omit unsupported claims or relations. Do not convert conjecture into findings.""",
    "answer": """Answer the question using the retrieved evidence in the requested language. Emit {"answer":"brief answer with citation markers [1], [2] for substantive claims","citations":[1,2],"insufficient":false}. Use only the numbered citations supplied. If evidence is insufficient set insufficient to true and return an empty citations list. Distinguish a supported source quote from an editorial summary.""",
}


def rows(obj, key):
    value = obj.get(key, [])
    return [row for row in value if isinstance(row, dict)] if isinstance(value, list) else []


def string(value, limit=1200):
    return value.strip()[:limit] if isinstance(value, str) else ""


def terms(value):
    plain = unicodedata.normalize("NFKC", value).casefold().replace("ё", "е")
    result = []
    for token in WORD.findall(plain):
        if len(token) < 2 or token in COMMON:
            continue
        if re.search(r"[а-я]", token) and len(token) >= 6:
            # Search normalization keeps common inflected Russian terms together.
            token = re.sub(
                r"(иями|ами|ями|ыми|ими|ого|ему|иях|иях|ях|ов|ев|ам|ом|ах|ая|яя|ые|ие|ий|ый|ое|ую|ей|ой|ая|ия|ии|ию|а|я|ы|и|у|е)$",
                "",
                token,
            )
        elif token.endswith("s") and len(token) > 4:
            token = token[:-1]
        result.append(token)
    return result


def normalized_quote(value):
    return " ".join(unicodedata.normalize("NFKC", value).split())


def localized_question(config):
    localized = config["settings"].get("localizedQuestion", {})
    return localized.get(config["language"], config["question"])


def paper_summary(paper, language):
    return (
        paper.get("summaries", {}).get(language)
        or paper.get("abstract")
        or paper.get("summaries", {}).get("en")
        or paper["title"]
    )


def title_matches(papers, query):
    """Keep title lookups separate from thematic relevance, including partial names and typos."""
    name = sources.normalized_title(query)
    if not name:
        return []
    tokens = set(terms(name))
    matches = []
    for paper in papers:
        title = sources.normalized_title(paper["title"])
        if title == name:
            return [paper]  # Avoid title parodies when the exact publication is available.
        overlap = len(tokens.intersection(terms(title))) / max(1, len(tokens))
        within = " " + name + " " in " " + title + " "
        ratio = SequenceMatcher(None, name, title).ratio()
        if within or overlap >= 0.75 or (len(name) >= 8 and ratio >= 0.82):
            matches.append(((within, overlap, ratio), paper))
    return [paper for _, paper in sorted(matches, key=lambda match: match[0], reverse=True)]


def nearest_papers(papers, seed):
    """Fallback similarity uses the seed itself. Citations alone give no evidence of topical fit."""
    title = set(terms(seed["title"]))
    abstract = set(terms(seed.get("abstract", "")[:1200])) - title

    def score(paper):
        headline = set(terms(paper["title"]))
        text = headline | set(terms(paper.get("abstract", "")[:1200]))
        return (
            3 * len(title & headline)
            + len(title & text)
            + len(abstract & headline)
            + len(abstract & text) / 3
        ) / math.sqrt(max(1, len(title | headline)))

    return sorted((p for p in papers if score(p)), key=score, reverse=True)


def rank_discovery(papers, config, route, query, *, seed=None):
    language = config["language"]
    if route.get("provider", "builtin") == "builtin":
        q = set(terms(query + " " + localized_question(config)))
        return sorted(
            papers,
            key=lambda paper: (
                -len(q.intersection(terms(paper["title"] + " " + paper.get("abstract", "")[:1000])))
            ),
        )[:40]
    candidates = sorted(papers, key=lambda p: -len(set(terms(query)).intersection(terms(p["title"]))))[:36]
    data = [
        {"id": p["id"], "title": p["title"], "year": p.get("year"), "abstract": p.get("abstract", "")[:700]}
        for p in candidates
    ]
    payload = {"question": localized_question(config), "query": query, "papers": data}
    if seed:
        payload.update(
            question="Which paper is closest to the seed in task, method and results?",
            seed={"title": seed["title"], "abstract": seed.get("abstract", "")[:1200]},
        )
    result = providers.generate(
        route,
        PROMPTS["rank"],
        payload,
        language,
        cwd=config.get("workspace"),
        timeout=120,
    )
    return screened_papers(result, candidates, language)


def screened_papers(result, candidates, language):
    ranked, by_id = {}, {p["id"]: p for p in candidates}
    for row in rows(result, "papers"):
        paper_id = string(row.get("id"), 240)
        if paper_id not in by_id:
            continue
        paper = by_id[paper_id]
        summary = string(row.get("summary"), 620)
        if summary:
            paper.setdefault("summaries", {})[language] = summary
        reason = string(row.get("reason"), 420)
        if reason:
            paper.setdefault("triage", {})[language] = reason
        ranked[paper_id] = paper
    return list(ranked.values()) + [p for p in candidates if p["id"] not in ranked]


def evidence_payload(store, db, project):
    papers = [p for p in store.papers(db, project) if p["status"] == "include"]
    return [
        (paper, store.source(db, project, paper, prefer_full_text=True)) for paper in papers
    ], store.revision(db, project)


def text_parts(blocks, limit=24000):
    """Bound each request, never the number of passages in a paper."""
    part, size = [], 0
    for block in blocks:
        cost = len(block["text"]) + len(block["id"]) + 48
        if part and size + cost > limit:
            yield part
            part, size = [], 0
        part.append(block)
        size += cost
    if part:
        yield part


def selected_blocks(blocks, question, limit=8):
    """Short preview for reading cards only."""
    if len(blocks) <= limit:
        return blocks
    q = set(terms(question))
    # Avoid spending the preview budget on the last pages of a bibliography. Include
    # definitional context as well as outcomes, even for an English paper and RU question.
    scores, texts = {}, {}
    for k, block in enumerate(blocks[1:], 1):
        text = texts[k] = block["text"].casefold()
        refs = len(re.findall(r"\b(?:19|20)\d\d\b", text)) >= 4 and bool(
            re.search(r"arxiv:|doi[:.]|proceedings|\[\d+\]|vol\. |pp\. ", text)
        )
        topical = len(q.intersection(terms(text))) if any(token in text for token in q) else 0
        scores[k] = (not refs, topical)
    chosen = {0}
    for words in (
        ("defined as", "we define", "refers to", "definition", "определени", "называется"),
        ("mechanism", "methodology", "algorithm", "метод", "механизм"),
        ("baseline", "compared with", "compared to", "по сравнению"),
        ("dataset", "benchmark", "experimental setup", "эксперимент"),
        ("ablation", "sensitivity", "error analysis", "абляци"),
        ("results", "findings", "evaluation", "результат", "оценк"),
        ("conclusion", "limitation", "discussion", "ограничени", "вывод", "заключение"),
    ):
        candidates = [
            k for k in scores if scores[k][0] and k not in chosen and any(w in texts[k] for w in words)
        ]
        if candidates:
            chosen.add(max(candidates, key=scores.get))
    ranked = sorted(scores, key=scores.get, reverse=True)
    selected = chosen | set([k for k in ranked if k not in chosen and scores[k][0]][: limit - len(chosen)])
    return [blocks[k] for k in sorted(selected)]


def candidate_terms(row):
    labels = row.get("terms")
    if not isinstance(labels, list):
        return []
    return list(
        dict.fromkeys(t.strip() for t in labels if isinstance(t, str) and 1 < len(t.strip()) <= 140)
    )


def validated_claims(raw, paper, source):
    blocks = {b["id"]: b for b in source["blocks"]}
    claims = []
    used = set()
    for row in rows(raw, "claims"):
        block = blocks.get(string(row.get("block"), 80))
        quote = normalized_quote(string(row.get("quote"), 900))
        claim = string(row.get("claim"), 680)
        if (
            not block
            or not claim
            or not 4 <= len(quote.split()) <= 25
            or quote not in normalized_quote(block["text"])
            or quote in used
        ):
            continue
        used.add(quote)
        url = source["url"]
        if source["kind"] == "fulltext" and block.get("page"):
            url = url.split("#")[0] + "#page=" + str(block["page"])
        claims.append(
            {
                "id": f"{paper['id']}:{len(claims) + 1}",
                "paper": paper["id"],
                "block": block["id"],
                "kind": source["kind"],
                "url": url,
                "quote": quote,
                "claim": claim,
                "sourceVersion": source.get("version"),
                "sourceTitle": paper.get("title"),
                "limits": string(row.get("limits"), 360),
                "sourceText": block["text"],
                "terms": candidate_terms(row),
                "type": string(row.get("type"), 26),
                **({"triple": triple} if (triple := typed_triplet(row.get("triple"))) else {}),
            }
        )
    return claims


def generated_review(out, claims, config, *, allow_empty=False):
    evidence = {c["id"]: c for c in claims}
    types = proposed_types(out.get("types"))
    concepts, edges, known = [], [], set()
    for row in rows(out, "concepts"):
        ident, title, definition = (
            string(row.get("id"), 80),
            string(row.get("title"), 140),
            string(row.get("definition"), 2100),
        )
        refs = row.get("claims")
        if not (
            re.fullmatch(r"[a-z0-9][a-z0-9-]{0,60}", ident)
            and ident not in known
            and title
            and definition
            and isinstance(refs, list)
        ):
            continue
        confirmed = [
            evidence[k] for k in dict.fromkeys(k for k in refs if isinstance(k, str) and k in evidence)
        ]
        if not confirmed:
            continue
        known.add(ident)
        aliases = row.get("aliases", [])
        concepts.append(
            {
                "id": ident,
                "title": title,
                "definition": definition,
                "detail": string(row.get("detail"), 1400),
                "nuance": string(row.get("nuance"), 1100),
                "aliases": [string(a, 100) for a in aliases[:10] if isinstance(a, str)]
                if isinstance(aliases, list)
                else [],
                "evidence": confirmed,
                **({"classId": class_id} if (class_id := slug(row.get("classId"))) in types else {}),
            }
        )
    anchors = {c["id"]: {e["id"] for e in c["evidence"]} for c in concepts}
    seen_edges = set()
    for row in rows(out, "edges"):
        a, b = string(row.get("source"), 80), string(row.get("target"), 80)
        label, refs = string(row.get("label"), 120), row.get("claims", [])
        predicate = slug(row.get("predicate"))
        valid_ids = (
            [k for k in refs if isinstance(k, str) and k in evidence] if isinstance(refs, list) else []
        )
        if (
            a in known
            and b in known
            and a != b
            and label
            and (a, b, predicate) not in seen_edges
            and anchors[a].intersection(valid_ids)
            and anchors[b].intersection(valid_ids)
        ):
            if predicate:
                shared = anchors[a] & anchors[b]
                valid_ids = list(
                    dict.fromkeys(k for k in valid_ids if k in shared and evidence[k].get("triple"))
                )
                if not valid_ids:
                    continue
            seen_edges.add((a, b, predicate))
            edges.append(
                {
                    "source": a,
                    "target": b,
                    "label": label,
                    "claims": valid_ids,
                    **({"predicate": predicate} if predicate else {}),
                }
            )
    if not concepts and not allow_empty:
        raise providers.ProviderError("The model produced no evidence-linked concepts")
    return {
        "title": string(out.get("title"), 180) or config["title"],
        "intro": string(out.get("intro"), 2400),
        "concepts": concepts,
        "edges": edges,
        **({"types": list(types.values())} if types else {}),
    }


def review_batch(items, route, process, progress, stage, start, stop, describe):
    # Report one actual member of the pending set; it may be one of several in flight.
    workers = 1 if route.get("provider") in providers.ENDPOINTS else 6
    total = len(items)
    started = monotonic()
    tasks, pending = [], {}
    error, done = None, 0
    with ThreadPoolExecutor(max_workers=workers, thread_name_prefix=stage) as pool:
        while True:
            # Stop dispatch on failure, but let in-flight calls save their results.
            while not error and len(tasks) < total and len(pending) < workers:
                item = items[len(tasks)]
                task = pool.submit(process, item)
                tasks.append(task)
                pending[task] = item
            if error and not pending:
                raise error
            progress(
                stage,
                start + (stop - start) * done // total,
                checked=done,
                total=total,
                active=len(pending),
                elapsed=int(monotonic() - started),
                draining=bool(error),
                activity=describe(next(iter(pending.values()), items[-1])),
            )
            if not pending:
                return [task.result() for task in tasks]
            finished, _ = wait(pending, timeout=4, return_when=FIRST_COMPLETED)
            for task in finished:
                del pending[task]
                if task.exception():
                    error = error or task.exception()
                else:
                    done += 1


def term_index(claims):
    index = defaultdict(list)
    for claim in claims:
        triple = claim.get("triple", {})
        labels = [*claim.get("terms", []), triple.get("subject"), triple.get("object")]
        for label in dict.fromkeys(labels):
            if label:
                index[label].append(claim["id"])
    return dict(index)


def synthesis_groups(claims, limit=SYNTHESIS_GROUP):
    # Keep papers mentioning the same specific term close, without duplicating claims.
    if len(claims) <= SYNTHESIS_GROUP:
        return [claims]
    by_id = {claim["id"]: claim for claim in claims}
    index = defaultdict(dict)
    for name, ids in term_index(claims).items():
        key = unicodedata.normalize("NFKC", name).casefold()
        index[key].update(dict.fromkeys(ids))
    ordered = {}
    for refs in sorted(index.values(), key=len):
        if len(refs) > 1:
            # Compare different papers first when a term has more evidence than fits in one draft.
            by_paper = defaultdict(list)
            for ref in refs:
                by_paper[by_id[ref]["paper"]].append(ref)
            for row in zip_longest(*by_paper.values()):
                ordered.update(dict.fromkeys(ref for ref in row if ref is not None))
    ordered.update(by_id)
    values = list(ordered.values())
    groups, batch, size = [], [], 0
    for claim in values:
        cost = len(str(concise_claim(claim))) + len(str(claim.get("terms", [])))
        if batch and (len(batch) == limit or size + cost > 24000):
            groups.append(batch)
            batch, size = [], 0
        batch.append(claim)
        size += cost
    return [*groups, batch]


def concise_claim(claim):
    # Keep all the evidence and qualifications. File locations, verdict explanations and
    # hashes stay on the stored original; they do not have to travel twice per concept.
    return {
        key: claim[key]
        for key in ("id", "paper", "kind", "type", "quote", "claim", "limits", "triple")
        if claim.get(key)
    }


def audit_payload(review):
    claims = {}
    concepts = []
    for concept in review["concepts"]:
        item = {key: value for key, value in concept.items() if key != "evidence"}
        item["claims"] = [c["id"] for c in concept["evidence"]]
        claims.update({c["id"]: concise_claim(c) for c in concept["evidence"]})
        concepts.append(item)
    return {
        "concepts": concepts,
        "claims": claims,
        "edges": review["edges"],
        "intro": review["intro"],
        "types": review.get("types", []),
    }


def audited_review(review, audit):
    def approved(key):
        ids = audit.get(key)
        return {i for i in ids if isinstance(i, str)} if isinstance(ids, list) else set()

    definitions_only = approved("definitionsOnly")
    kept = approved("concepts") | definitions_only
    for concept in review["concepts"]:
        if concept["id"] in definitions_only:
            concept.update(detail="", nuance="")
    edges = {
        (string(edge.get("source"), 80), string(edge.get("target"), 80), slug(edge.get("predicate")))
        for edge in rows(audit, "edges")
    }
    pair_counts = Counter((edge["source"], edge["target"]) for edge in review["edges"])
    review["concepts"] = [c for c in review["concepts"] if c["id"] in kept]
    review["edges"] = [
        e
        for e in review["edges"]
        if e["source"] in kept
        and e["target"] in kept
        and (
            (e["source"], e["target"], e.get("predicate", "")) in edges
            or ((e["source"], e["target"], "") in edges and pair_counts[e["source"], e["target"]] == 1)
        )
    ]
    review["intro"] = string(audit.get("intro"), 2400)
    finish_ontology(review, audit)
    return review


def merge_reviews(reviews, config):
    reviews = [r for r in reviews if r["concepts"]]
    if not reviews:
        raise providers.ProviderError("The audit could not confirm any synthesized concept")
    if len(reviews) == 1:
        return reviews[0]

    # Only merge identical definitions here. The reconciliation pass considers other synonyms. Homonyms keep
    # separate anchors, and edges are remapped within the batch that proved them.
    types, concepts, edges = {}, {}, {}

    def unique(registry, ident, fields):
        key = ident
        suffix = 2
        while key in registry and any(registry[key].get(k) != v for k, v in fields.items()):
            key = f"{ident[:50]}-{suffix}"
            suffix += 1
        return key

    for review in reviews:
        type_map, concept_map = {}, {}
        local = review.get("ontology", {}).get("types", [])
        for row in local:
            key = unique(types, row["id"], {"label": row["label"]})
            type_map[row["id"]] = key
            types.setdefault(key, {"id": key, "label": row["label"]})
        for row in local:
            kind = types[type_map[row["id"]]]
            parent = type_map.get(row.get("parent"))
            kind["parent"] = parent if kind.get("parent", parent) == parent else None
        for concept in review["concepts"]:
            item = dict(concept)
            if item.get("classId"):
                item["classId"] = type_map[item["classId"]]
            key = unique(concepts, item["id"], {k: item.get(k) for k in ("title", "classId", "definition")})
            concept_map[item["id"]] = key
            if key in concepts:
                # The second set of quotes also supports this term. Keep one coherent
                # audited explanation; never splice unaudited paragraphs together.
                prior = concepts[key]

                def depth(c):
                    return bool(c.get("detail")) + bool(c.get("nuance"))

                item = dict(
                    max((prior, item), key=depth),
                    evidence=prior["evidence"] + item["evidence"],
                    aliases=list(dict.fromkeys([*prior.get("aliases", []), *item.get("aliases", [])])),
                )
            concepts[key] = dict(item, id=key)
        for edge in review["edges"]:
            a, b = concept_map[edge["source"]], concept_map[edge["target"]]
            key = (a, b, edge.get("predicate"), edge["label"])
            if key in edges:
                edges[key]["claims"].extend(edge["claims"])
            else:
                edges[key] = dict(edge, source=a, target=b)
    language = config["language"]
    title = config["settings"].get("localizedTitle", {}).get(language, config["title"])
    merged = {
        "title": title,
        "intro": "\n\n".join(dict.fromkeys(r["intro"] for r in reviews if r["intro"])),
        "types": list(types.values()),
        "concepts": list(concepts.values()),
        "edges": list(edges.values()),
    }
    finish_ontology(
        merged,
        {"types": list(types), "parents": [{"child": k, "parent": v["parent"]} for k, v in types.items()]},
    )
    return merged


def reconcile_catalog(review):
    # Sort nearby spellings together when the catalog spans several model requests.
    entries = [
        {k: c[k] for k in ("id", "title", "classId", "aliases", "definition") if c.get(k)}
        for c in sorted(review["concepts"], key=lambda c: c["title"].casefold())
    ]
    batch, size = [], 0
    for entry in entries:
        cost = len(str(entry))
        if batch and size + cost > 36000:
            yield batch
            batch, size = [], 0
        batch.append(entry)
        size += cost
    if batch:
        yield batch


def reconcile_concepts(review, catalogs, matches):
    """Keep audited wording and citations. No new edges or free-form definitions."""
    concepts = {c["id"]: c for c in review["concepts"]}
    mapping = {}
    for catalog, result in zip(catalogs, matches, strict=True):
        allowed = {c["id"] for c in catalog}
        for group in rows(result, "groups"):
            ids = group.get("ids")
            if not isinstance(ids, list) or not all(isinstance(k, str) and k in allowed for k in ids):
                continue
            if len(set(ids)) < 2 or len(set(ids)) != len(ids) or set(ids) & mapping.keys():
                continue
            entries = [concepts[k] for k in ids]
            if len({c.get("classId") for c in entries}) > 1:
                continue
            if any(e["source"] in ids and e["target"] in ids for e in review["edges"]):
                continue
            first = entries[0]
            first["aliases"] = list(
                dict.fromkeys(
                    name
                    for c in entries
                    for name in [c["title"], *c.get("aliases", [])]
                    if name != first["title"]
                )
            )
            first["evidence"] = list({e["id"]: e for c in entries for e in c["evidence"]}.values())
            mapping.update(dict.fromkeys(ids, first["id"]))
    review["concepts"] = [c for k, c in concepts.items() if mapping.get(k, k) == k]
    edges = {}
    for edge in review["edges"]:
        for end in ("source", "target"):
            edge[end] = mapping.get(edge[end], edge[end])
        key = edge["source"], edge["target"], edge.get("predicate"), edge["label"]
        if key in edges:
            edge["claims"] = list(dict.fromkeys(edges[key]["claims"] + edge["claims"]))
        edges[key] = edge
    review["edges"] = list(edges.values())
    if ontology := review.pop("ontology", None):
        review["types"] = ontology["types"]
        finish_ontology(
            review,
            {
                "types": [row["id"] for row in review["types"]],
                "parents": [{"child": row["id"], "parent": row.get("parent")} for row in review["types"]],
            },
        )


def review_with_models(
    config,
    pairs,
    search_route,
    verify_route,
    progress,
    *,
    generate=None,
    on_index=None,
    legacy_verify=False,
):
    generate = generate or providers.generate
    if verify_route.get("provider", "builtin") == "builtin":
        raise ValueError("Select a verification model to generate analytic cards")
    extract_route = search_route if search_route.get("provider", "builtin") != "builtin" else verify_route
    language, question = config["language"], localized_question(config)

    def read_part(item, blocks, subpart=None):
        paper, source, _, number, total = item
        out = generate(
            extract_route,
            PROMPTS["extract"] + " For each explicitly stated relation also emit triple with string fields "
            "subject, subjectType, relation, object, objectType. Omit triple for standalone claims.",
            {
                "question": question,
                "title": paper["title"],
                "paper": paper["id"],
                "version": source.get("version"),
                "sourceKind": source["kind"],
                "part": number,
                "parts": total,
                **({"subpart": subpart} if subpart else {}),
                "blocks": blocks,
            },
            language,
            cwd=config.get("workspace"),
        )
        return validated_claims(out, paper, {**source, "blocks": blocks})

    def extract(item):
        blocks = item[2]
        try:
            return read_part(item, blocks)
        except providers.ProviderError as exc:
            if exc.code != "timeout" or len(blocks) < 2:
                raise
            # One bounded retry, splitting only the slow part. Preserve order and quote anchors.
            midpoint = len(blocks) // 2
            return read_part(item, blocks[:midpoint], 1) + read_part(item, blocks[midpoint:], 2)

    claims, omitted, inspected, parts = [], [], [], []
    for paper, source in pairs:
        if paper.get("status") != "include":
            continue
        if source["kind"] != "fulltext" or not source["blocks"]:
            omitted.append(paper["id"])
            continue
        inspected.append(paper["id"])
        limit = 14000 if extract_route.get("provider") in providers.ENDPOINTS else 24000
        batches = list(text_parts(source["blocks"], limit))
        parts.extend((paper, source, batch, n, len(batches)) for n, batch in enumerate(batches, 1))
    if not parts:
        raise providers.ProviderError(
            "No complete papers are available. Add full text and retry.", "fulltext_required"
        )
    results = review_batch(
        parts,
        extract_route,
        extract,
        progress,
        "extract",
        8,
        49,
        lambda item: item[0]["title"] + (f" · {item[3]}/{item[4]}" if item[4] > 1 else ""),
    )
    seen = defaultdict(set)
    for result in results:
        for claim in result:
            paper = claim["paper"]
            if claim["quote"] in seen[paper]:
                continue
            seen[paper].add(claim["quote"])
            claim["id"] = f"{paper}:{len(seen[paper])}"
            claims.append(claim)
    if not claims:
        raise providers.ProviderError("No verbatim evidence survived full-text extraction.")

    def verify(batch):
        # Multiple claims often quote the same passage. Send that complete passage once.
        passages = {}
        compact = []
        for claim in batch:
            ref = passages.setdefault(claim["sourceText"], str(len(passages) + 1))
            compact.append({**concise_claim(claim), "terms": claim["terms"], "passage": ref})
        out = generate(
            verify_route,
            PROMPTS["verify"]
            + " Match each claim.passage to the full text in passages by its key. A claim with a triple is supported only if its predicate, orientation "
            "and both typed endpoints are supported by the source.",
            {"claims": compact, "passages": {key: text for text, key in passages.items()}},
            language,
            cwd=config.get("workspace"),
        )

        verified = {}
        allowed = {claim["id"] for claim in batch}
        for row in rows(out, "verdicts"):
            ident, status = string(row.get("id"), 300), row.get("status")
            if ident in allowed and status in ("supported", "uncertain", "rejected"):
                verified[ident] = (status, string(row.get("reason"), 440), candidate_terms(row))
        # Recover omissions in an enlarged response once, without rechecking explicit verdicts.
        if len(batch) > 9 and len(verified) < len(batch):
            missing = [c for c in batch if c["id"] not in verified]
            for i in range(0, len(missing), 9):
                verified.update(verify(missing[i : i + 9]))
        return verified

    # Keep 0.3.15 request boundaries when resuming an existing verification cache.
    remote = verify_route.get("provider") not in providers.ENDPOINTS
    width = 18 if remote and not legacy_verify and len(claims) > 54 else 9
    batches = []
    for start in range(0, len(claims), width):
        batch = claims[start : start + width]
        # Long independent passages can exhaust a model's input even after deduplication.
        if len(batch) > 9 and sum(map(len, {c["sourceText"] for c in batch})) > 20000:
            batches.extend([batch[:9], batch[9:]])
        else:
            batches.append(batch)
    results = review_batch(
        batches, verify_route, verify, progress, "verify", 50, 67, lambda batch: batch[0].get("sourceTitle")
    )
    verified = {ident: verdict for result in results for ident, verdict in result.items()}
    accepted, unresolved = [], []
    for claim in claims:
        clean = {k: v for k, v in claim.items() if k != "sourceText"}
        status, reason, labels = verified.get(claim["id"], ("uncertain", "", []))
        clean["terms"] = [t for t in labels if t in claim["terms"]]
        (accepted if status == "supported" else unresolved).append(
            {**clean, "status": status, "reason": reason}
        )
    if not accepted:
        raise providers.ProviderError("No extracted evidence was supported by the verification route")

    def synthesize(batch):
        out = generate(
            verify_route,
            PROMPTS["synthesize"]
            + " Induce an ontology: add types [{id,label,parent}] with stable ASCII slugs "
            "and a single immediate superclass or null. Add classId to typed concepts. Merge equivalent "
            "types and same-meaning entities within compatible classes; keep homonyms of different classes distinct. "
            "Use canonical predicate slugs on edges, normalize equivalent and inverse formulations to one direction, "
            "and cite the specific verified typed triplet attached to both endpoint concepts. "
            "Use relation-argument profiles to prioritize candidate superclass links; similar profiles alone do not prove "
            "subsumption. Unrelated concepts can remain without edges. Do not equate co-occurrence with a semantic relation.",
            {
                "question": question,
                "claims": [concise_claim(c) for c in batch],
                "termIndex": term_index(batch),
                "argumentProfiles": argument_profiles(batch),
            },
            language,
            cwd=config.get("workspace"),
        )
        return generated_review(out, batch, config, allow_empty=True)

    def audit_draft(draft):
        verdict = generate(
            verify_route,
            PROMPTS["audit"]
            + " Echo the predicate slug on each accepted typed edge. Verify each relation and "
            "its direction using the cited triplets. Return approved type IDs in types and approved immediate "
            "subclass links in parents [{child,parent}]. Reject a typed concept when its class assignment is unsupported.",
            audit_payload(draft),
            language,
            cwd=config.get("workspace"),
        )
        return audited_review(dict(draft), verdict)

    index = term_index(accepted)
    if on_index and index:
        on_index(index, accepted)
    groups = synthesis_groups(accepted, 24 if remote and len(accepted) > 60 else SYNTHESIS_GROUP)
    drafts = review_batch(
        groups,
        verify_route,
        synthesize,
        progress,
        "synthesize",
        68,
        87,
        lambda group: next(iter(term_index(group)), group[0].get("sourceTitle")),
    )
    drafts = [draft for draft in drafts if draft["concepts"]]
    if not drafts:
        raise providers.ProviderError("The model produced no evidence-linked concepts")
    proposed = sum(len(draft["concepts"]) for draft in drafts)
    audited = review_batch(
        drafts,
        verify_route,
        audit_draft,
        progress,
        "audit",
        88,
        98,
        lambda draft: draft["concepts"][0]["title"],
    )
    review = merge_reviews(audited, config)
    if sum(bool(r["concepts"]) for r in audited) > 1 and len(review["concepts"]) > 1:
        catalogs = list(reconcile_catalog(review))
        matches = review_batch(
            catalogs,
            verify_route,
            lambda catalog: generate(
                verify_route,
                PROMPTS["reconcile"],
                {"question": question, "entries": catalog},
                language,
                cwd=config.get("workspace"),
            ),
            progress,
            "reconcile",
            98,
            99,
            lambda catalog: catalog[0]["title"],
        )
        reconcile_concepts(review, catalogs, matches)
    cited = {e["id"] for concept in review["concepts"] for e in concept["evidence"]}
    review.update(
        origin="model",
        notes=unresolved,
        inspected=inspected,
        omitted=omitted,
        termIndex=index,
        supporting=[c for c in accepted if c["id"] not in cited],
        coverage={
            "fullTexts": len(inspected),
            "blocks": sum(len(item[2]) for item in parts),
            "parts": len(parts),
            "extracted": len(claims),
            "supported": len(accepted),
            "proposed": proposed,
            "cited": len(cited),
            "papers": len({c["paper"] for c in accepted}),
        },
        routes={"extract": extract_route, "verify": verify_route},
    )
    return review


def markdown_label(value):
    return value.replace("\n", " ").replace("[", "\\[").replace("]", "\\]")


def export_index(config, review, papers):
    language = config["language"]
    ru = language == "ru"
    heading = "Публикации" if ru else "Publications"
    source_heading = "Источники" if ru else "Sources"
    allowed = {p["id"]: p for p in papers if p["status"] in ("include", "external")}
    if review and review.get("coverage", {}).get("fullTexts"):
        allowed = {k: p for k, p in allowed.items() if p["status"] == "include"}
    title = config["settings"].get("localizedTitle", {}).get(language, config["title"])
    text = [
        "# " + (review["title"] if review else title),
        "",
        review.get("intro", "") if review else "",
        "",
    ]
    if review and not review["stale"] and review.get("coverage", {}).get("fullTexts"):
        n = len(review["inspected"])
        total = n + len(review["omitted"])
        text.extend([f"Полные тексты: {n} из {total}." if ru else f"Full texts: {n} of {total}.", ""])
        for pid in review["omitted"]:
            if pid in allowed:
                text.append(
                    ("- Нет полного текста: " if ru else "- Missing full text: ")
                    + markdown_label(allowed[pid]["title"])
                )
        text.append("")
    if review and review["stale"]:
        text.extend(
            [
                "> "
                + (
                    "Обзор требует обновления после изменений корпуса."
                    if ru
                    else "The review needs rebuilding after corpus changes."
                ),
                "",
            ]
        )
    if review:
        for concept in review["concepts"]:
            if not any(e["paper"] in allowed for e in concept["evidence"]):
                continue
            text.extend(["## " + concept["title"], "", concept["definition"], ""])
            if concept.get("aliases"):
                text.extend(
                    [
                        ("Другие названия: " if ru else "Also known as: ")
                        + ", ".join(markdown_label(name) for name in concept["aliases"]),
                        "",
                    ]
                )
            if concept.get("detail"):
                text.extend(
                    ["### Как это работает" if ru else "### How it works", "", concept["detail"], ""]
                )
            if concept.get("nuance"):
                heading_nuance = "Нюансы и границы применимости" if ru else "Distinctions and limits"
                text.extend(["### " + heading_nuance, "", concept["nuance"], ""])
            text.extend(["**" + source_heading + "**", ""])
            for evidence in concept["evidence"]:
                p = allowed.get(evidence["paper"])
                if p:
                    label = markdown_label(p["title"])
                    link = evidence["url"]
                    kind = evidence["kind"]
                    location = {
                        "abstract": "Аннотация" if ru else "Abstract",
                        "excerpt": "Выдержка" if ru else "Excerpt",
                        "fulltext": "Полный текст" if ru else "Full text",
                    }.get(kind, kind)
                    if evidence["block"] != kind:
                        location += " · " + evidence["block"]
                    text.append(f"- [{label}](<{link}>) · {location} — {evidence['claim']}")
                    if evidence.get("quote"):
                        text.append(f"  > {evidence['quote']}")
                    if evidence.get("limits"):
                        text.append(f"  - {evidence['limits']}")
            text.append("")
    if review and not review["stale"] and review.get("termIndex"):
        text.extend(
            ["## Термины в проверенных свидетельствах" if ru else "## Terms in verified claims", ""]
        )
        entries = [e for concept in review["concepts"] for e in concept["evidence"]]
        index = {e["id"]: e for e in entries + review.get("supporting", []) if e["paper"] in allowed}
        for term, ids in sorted(review["termIndex"].items()):
            refs = [
                f"[{markdown_label(allowed[e['paper']]['title'])}](<{e['url']}>) · {e['block']}"
                for ident in ids
                if (e := index.get(ident))
            ]
            if refs:
                text.append(f"- **{markdown_label(term)}** — " + ", ".join(dict.fromkeys(refs)))
        text.append("")
    if review and not review["stale"] and review.get("supporting"):
        text.extend(
            [
                "## Проверенные свидетельства вне определений"
                if ru
                else "## Verified evidence outside definitions",
                "",
            ]
        )
        for item in review["supporting"]:
            if item["paper"] not in allowed:
                continue
            label = markdown_label(allowed[item["paper"]]["title"])
            text.append(f"- [{label}](<{item['url']}>) · {item['block']} — {item['claim']}")
            text.append("  > " + item["quote"])
            if item.get("limits"):
                text.append("  - " + item["limits"])
        text.append("")
    if review:
        text.extend(ontology_markdown(review, ru))
    text.extend(["## " + heading, ""])
    for p in allowed.values():
        text.append(
            f"- [{markdown_label(p['title'])}](<{p['url']}>) · {p.get('year') or '—'} · {p['status']}"
        )
    return "\n".join(text) + "\n"


def graph_search(query, config, review, papers, links, sources=None):
    language = config["language"]
    allowed = {p["id"]: p for p in papers if p["status"] in ("include", "external")}
    concepts = {
        c["id"]: c
        for c in (review or {}).get("concepts", [])
        if any(e["paper"] in allowed for e in c["evidence"])
    }
    docs, adjacent = {}, defaultdict(set)
    query_terms = set(terms(query))
    passages = {}
    for paper_id, p in allowed.items():
        docs[paper_id] = (
            p["title"] + " " + paper_summary(p, language) + " " + " ".join(p.get("authors", []))
        )
    for ident, concept in concepts.items():
        key = "concept:" + ident
        docs[key] = " ".join(
            [
                concept["title"],
                concept["definition"],
                concept.get("detail", ""),
                concept.get("nuance", ""),
                *concept["aliases"],
            ]
        )
        for e in concept["evidence"]:
            if e["paper"] in allowed:
                adjacent[key].add(e["paper"])
                adjacent[e["paper"]].add(key)
    for edge in (review or {}).get("edges", []):
        a, b = "concept:" + edge["source"], "concept:" + edge["target"]
        cited = set(edge.get("claims", ()))
        if (
            a in docs
            and b in docs
            and (
                not cited
                or any(
                    item.get("id") in cited and item["paper"] in allowed
                    for node in (concepts[edge["source"]], concepts[edge["target"]])
                    for item in node["evidence"]
                )
            )
        ):
            adjacent[a].add(b)
            adjacent[b].add(a)
    for link in links:
        a, b = link["source"], link["target"]
        if a in allowed and b in allowed:
            adjacent[a].add(b)
            adjacent[b].add(a)
    candidates = []
    for paper_id, source in (sources or {}).items():
        if paper_id not in allowed or source["kind"] not in ("excerpt", "fulltext"):
            continue
        matching = [
            (len(query_terms.intersection(terms(block["text"]))), block) for block in source["blocks"]
        ]
        for hits, block in sorted(matching, key=lambda row: -row[0])[:3]:
            if hits:
                candidates.append((hits, paper_id, source, block))
    for _, paper_id, source, block in sorted(candidates, key=lambda row: -row[0])[:36]:
        key = "source:" + paper_id + "#" + block["id"]
        docs[key] = block["text"]
        passages[key] = (paper_id, source, block)
        adjacent[paper_id].add(key)
        adjacent[key].add(paper_id)
        for concept in concepts.values():
            if any(
                e["paper"] == paper_id
                and e["block"] == block["id"]
                and e.get("sourceVersion") == source["version"]
                for e in concept["evidence"]
            ):
                concept_key = "concept:" + concept["id"]
                adjacent[key].add(concept_key)
                adjacent[concept_key].add(key)
    tokenized = {k: Counter(terms(v)) for k, v in docs.items()}
    avg_len = sum(map(sum_counts, tokenized.values())) / len(docs) if docs else 1
    freqs = {q: sum(q in counts for counts in tokenized.values()) for q in query_terms}
    scores = {
        key: sum(
            math.log(1 + (len(docs) - freqs[q] + 0.5) / (freqs[q] + 0.5))
            * (2.2 * counts[q])
            / (counts[q] + 1.2 * (0.25 + 0.75 * max(1, sum_counts(counts)) / max(1, avg_len)))
            for q in query_terms
            if counts[q]
        )
        for key, counts in tokenized.items()
    }
    embedding = config["settings"].get("embedding", "lexical")
    method, warning = "lexical+graph", None
    if embedding in EMBEDDERS and docs:
        try:
            q = embed(embedding, (query,), "query")[0]
            vectors = embed(embedding, tuple(docs.values()), "document")
            maximum = max(1e-6, *scores.values())
            floor = SEMANTIC_FLOORS[embedding]
            scores = {
                key: 0.52 * scores[key] / maximum + 0.48 * max(0, float(q @ vector) - floor) / (1 - floor)
                for key, vector in zip(docs, vectors, strict=True)
            }
            method = embedding + "+lexical+graph"
        except Exception:
            # Missing packages, weights and runtime errors use the same local fallback.
            warning = "embedder_unavailable"
    direct = sorted(
        (key for key, score in scores.items() if score > 0), key=lambda key: (-scores[key], key)
    )[:8]
    combined, via = {k: scores[k] for k in direct}, {}
    for a in direct[:5]:
        for b in sorted(adjacent[a])[:10]:
            context_score = scores[a] * 0.32
            if context_score > combined.get(b, 0):
                combined[b], via[b] = context_score, a
    matches, citations = [], []

    def cite(evidence):
        anchor = (evidence["paper"], evidence.get("block"), evidence.get("sourceVersion"))
        claim = evidence.get("claim")
        title = allowed[evidence["paper"]]["title"]
        for i, existing in enumerate(citations):
            if anchor != (existing["paper"], existing.get("block"), existing.get("sourceVersion")):
                continue
            previous = existing.get("claim")
            if claim == previous and (claim or existing.get("quote") == evidence.get("quote")):
                return
            if anchor[1] and anchor[2] and bool(claim) != bool(previous):
                left = set(terms(evidence.get("quote") or ""))
                right = set(terms(existing.get("quote") or ""))
                shared = len(left & right)
                if (
                    left
                    and right
                    and (left == right or shared >= max(3, 0.75 * min(len(left), len(right))))
                ):
                    if claim:
                        citations[i] = {**evidence, "n": existing["n"], "title": title}
                    return
        if len(citations) < 14:
            citations.append({**evidence, "n": len(citations) + 1, "title": title})

    for key in sorted(combined, key=lambda key: (-combined[key], key))[:12]:
        if key.startswith("concept:"):
            c = concepts[key[8:]]
            matches.append(
                {
                    "id": c["id"],
                    "type": "concept",
                    "title": c["title"],
                    "text": c["definition"],
                    "via": via.get(key),
                }
            )
            for e in c["evidence"][:5]:
                if e["paper"] in allowed:
                    cite(e)
        elif key in passages:
            paper_id, source, block = passages[key]
            title = allowed[paper_id]["title"]
            original = source["url"]
            if source["kind"] == "fulltext" and block.get("page"):
                original = original.split("#")[0] + "#page=" + str(block["page"])
            words = block["text"].split()
            hit = next((i for i, word in enumerate(words) if query_terms.intersection(terms(word))), 0)
            start = max(0, hit - 5)
            quote = " ".join(words[start : start + 24])
            matches.append(
                {
                    "id": paper_id,
                    "type": "source",
                    "title": title,
                    "text": quote,
                    "block": block["id"],
                    "sourceVersion": source["version"],
                    "via": via.get(key),
                }
            )
            cite(
                {
                    "paper": paper_id,
                    "block": block["id"],
                    "kind": source["kind"],
                    "sourceVersion": source["version"],
                    "url": original,
                    "quote": quote,
                    "claim": "",
                }
            )
        else:
            p = allowed[key]
            matches.append(
                {
                    "id": key,
                    "type": "paper",
                    "title": p["title"],
                    "text": paper_summary(p, language)[:520],
                    "via": via.get(key),
                }
            )
            cite(
                {
                    "paper": key,
                    "block": "summary",
                    "kind": "summary",
                    "url": p["url"],
                    "claim": paper_summary(p, language)[:520],
                }
            )
    return {"matches": matches, "citations": citations, "method": method, "warning": warning}


def sum_counts(counts):
    return sum(counts.values())


def answer_query(config, query, result):
    language = config["language"]
    route = config["settings"].get("verify", {})
    if not result["citations"]:
        return {"answer": "", "citations": []}
    answer = providers.generate(
        route,
        PROMPTS["answer"],
        {"question": query, "sources": result["citations"]},
        language,
        cwd=config.get("workspace"),
    )
    text = string(answer.get("answer"), 4200)
    indices = sorted({int(x) for x in re.findall(r"\[(\d{1,3})\]", text)})
    allowed = {r["n"] for r in result["citations"]}
    reported = answer.get("citations")
    if answer.get("insufficient") is True and not indices and reported == []:
        return {"answer": "", "citations": []}
    if (
        not text
        or not indices
        or not isinstance(reported, list)
        or any(type(n) is not int or n not in allowed for n in reported)
        or set(indices) != set(reported)
    ):
        raise providers.ProviderError("Answer contained an invalid source reference")
    return {"answer": text, "citations": [r for r in result["citations"] if r["n"] in indices]}

"""Evidence validation, review generation and graph-assisted retrieval."""

import math
import re
import unicodedata
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor, as_completed

from . import providers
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
REVIEW_LIMIT = 12

PROMPTS = {
    "plan": """Emit {"queries":["English query", ...]}. Return up to three short bibliographic queries using distinct terminology for this topic. Preserve terminology relevant to the research question.""",
    "rank": """Rank bibliographic candidates against the project question, starting with the most relevant. Emit {"papers":[{"id":"known ID","summary":"one bounded sentence based on provided metadata","reason":"how it relates and any uncertainty","relevance":0.0}]}. Include only listed IDs, never invent a title, result or reference. If all you see is a title, describe the apparent subject and mark uncertainty.""",
    "extract": """Extract at most three auditable claims relevant to the project question. Emit {"claims":[{"block":"provided block ID","quote":"verbatim continuous excerpt in its original language, 4 to 25 words","claim":"bounded interpretation in the requested language","limits":"conditions or uncertainty","type":"finding|hypothesis|definition"}]}. Preserve numerical denominators, comparisons and qualifications. If no claim is supported return an empty list.""",
    "verify": """Read each quote in its supplied source block. Independently check whether the statement is supported in context and whether the conditions were kept. Emit {"verdicts":[{"id":"known ID","status":"supported|uncertain|rejected","reason":"brief rationale"}]}. Use uncertain if the source cannot justify the scope; do not infer missing results.""",
    "synthesize": """Build a conceptual review from the verified claims. Emit {"title":"localized title","intro":"careful synthesis","types":[{"id":"class slug","label":"localized type","parent":null}],"concepts":[{"id":"stable ASCII slug","title":"localized term","definition":"clear self-contained definition","detail":"explanation grounded in the cited claims","nuance":"distinctions and limits","classId":"class slug","aliases":["recognizable equivalents"],"claims":["known claim ID"]}],"edges":[{"source":"concept ID","target":"concept ID","predicate":"relation slug","label":"localized relation","claims":["known typed claim ID"]}]}. Write for a curious reader who has not read the papers. In definition, use two or three natural sentences to explain what the term means and why it matters for this question. In detail, add a new fact from the cited claims. Explain a mechanism step by step if supported. When only results are available, illustrate the definition with a reported outcome, naming the task, measurement and comparator where given. Keep numerical differences distinct from absolute scores. Read the three paragraphs as one text. Cut repeated statements, generic lead-ins and commentary about the writing or the abstract. In nuance, contrast supported readings, scope conditions or a nearby concept. Aim for 80-140 words across all three fields where the evidence allows. Cite all supporting claim IDs on that concept. Never add unsupported detail, analogies or examples. Omit an optional paragraph if the claims cannot support it. Avoid repeated paraphrases and undefined jargon. For each relevant verified triple, cite its claim on both endpoint concepts and its edge. Distinguish observed effects, hypotheses and conflicting results. Preserve evidence scope. Do not invent facts or citations.""",
    "audit": """Review the synthesized concepts and relationship labels against the provided evidence and its limits. Check the definition, detail and nuance against each concept's own cited claims. Reject a concept if any paragraph is unsupported. Return {"concepts":["supported concept ID"],"types":["approved class slug"],"parents":[{"child":"class slug","parent":"immediate superclass slug"}],"edges":[{"source":"supported source ID","target":"supported target ID","predicate":"exact predicate slug"}],"intro":"supported synthesis only"}. For each supported edge, copy the identifiers including predicate from the provided edge. Omit unsupported claims or relations. Do not convert conjecture into findings.""",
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


def rank_discovery(papers, config, route, query):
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
    result = providers.generate(
        route,
        PROMPTS["rank"],
        {"question": localized_question(config), "papers": data},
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
    papers = [p for p in store.papers(db, project) if p["status"] in ("include", "external")]
    papers.sort(key=lambda p: p["status"] == "external")
    return [(paper, store.source(db, project, paper)) for paper in papers], store.revision(db, project)


def selected_blocks(blocks, question):
    if len(blocks) <= 7:
        return blocks
    q = set(
        terms(question) + terms("evaluation materials methodology findings results limitations conclusions")
    )
    ranked = sorted(range(1, len(blocks)), key=lambda k: -len(q.intersection(terms(blocks[k]["text"]))))
    selected = {0, *ranked[:5], *range(max(0, len(blocks) - 2), len(blocks))}
    return [blocks[k] for k in sorted(selected)]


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
                "sourceText": block["text"][:2400],
                "type": string(row.get("type"), 26),
                **({"triple": triple} if (triple := typed_triplet(row.get("triple"))) else {}),
            }
        )
    return claims[:3]


def generated_review(out, claims, config):
    evidence = {c["id"]: c for c in claims}
    types = proposed_types(out.get("types"))
    concepts, edges, known = [], [], set()
    for row in rows(out, "concepts")[:22]:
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
    for row in rows(out, "edges")[:40]:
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
    if not concepts:
        raise providers.ProviderError("The model produced no evidence-linked concepts")
    return {
        "title": string(out.get("title"), 180) or config["title"],
        "intro": string(out.get("intro"), 2400),
        "concepts": concepts,
        "edges": edges,
        **({"types": list(types.values())} if types else {}),
    }


def review_batch(items, route, process, progress, stage, start, stop):
    # Keep local inference serial so multiple context windows do not exhaust GPU memory.
    workers = 1 if route.get("provider") in providers.ENDPOINTS else 6
    pool = ThreadPoolExecutor(max_workers=workers, thread_name_prefix=stage)
    try:
        progress(stage, start)
        tasks = [pool.submit(process, item) for item in items]
        for done, task in enumerate(as_completed(tasks), 1):
            task.result()
            progress(stage, start + (stop - start) * done // len(tasks))
        # Verification batches and claim references must follow corpus order.
        return [task.result() for task in tasks]
    finally:
        pool.shutdown(cancel_futures=True)


def review_with_models(config, pairs, search_route, verify_route, progress, *, generate=None):
    generate = generate or providers.generate
    if verify_route.get("provider", "builtin") == "builtin":
        raise ValueError("Select a verification model to generate analytic cards")
    extract_route = search_route if search_route.get("provider", "builtin") != "builtin" else verify_route
    language, question = config["language"], localized_question(config)

    def extract(pair):
        paper, source = pair
        if not source["blocks"]:
            return None
        blocks = selected_blocks(source["blocks"], question)
        out = generate(
            extract_route,
            PROMPTS["extract"] + " For each explicitly stated relation also emit triple with string fields "
            "subject, subjectType, relation, object, objectType. Omit triple for standalone claims.",
            {"question": question, "title": paper["title"], "sourceKind": source["kind"], "blocks": blocks},
            language,
            cwd=config.get("workspace"),
        )
        return validated_claims(out, paper, source)

    claims, omitted, inspected = [], [], []
    inputs = pairs[:REVIEW_LIMIT]
    results = review_batch(inputs, extract_route, extract, progress, "extract", 8, 63)
    for (paper, _), result in zip(inputs, results, strict=True):
        if result is None:
            omitted.append(paper["id"])
        else:
            inspected.append(paper["id"])
            claims.extend(result)
    if not claims:
        raise providers.ProviderError(
            "No verbatim evidence survived extraction. Import full text or add source excerpts."
        )

    def verify(batch):
        return generate(
            verify_route,
            PROMPTS["verify"] + " A claim with a triple is supported only if its predicate, orientation "
            "and both typed endpoints are supported by the source.",
            {"claims": batch},
            language,
            cwd=config.get("workspace"),
        )

    verified = {}
    batches = [claims[start : start + 9] for start in range(0, len(claims), 9)]
    results = review_batch(batches, verify_route, verify, progress, "verify", 66, 86)
    for batch, out in zip(batches, results, strict=True):
        allowed = {claim["id"] for claim in batch}
        for row in rows(out, "verdicts"):
            ident, status = string(row.get("id"), 300), row.get("status")
            if ident in allowed and status in ("supported", "uncertain", "rejected"):
                verified[ident] = (status, string(row.get("reason"), 440))
    accepted, unresolved = [], []
    for claim in claims:
        clean = {k: v for k, v in claim.items() if k != "sourceText"}
        status, reason = verified.get(claim["id"], ("uncertain", ""))
        (accepted if status == "supported" else unresolved).append(
            {**clean, "status": status, "reason": reason}
        )
    if not accepted:
        raise providers.ProviderError("No extracted evidence was supported by the verification route")
    progress("synthesize", 88)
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
        {"question": question, "claims": accepted, "argumentProfiles": argument_profiles(accepted)},
        language,
        cwd=config.get("workspace"),
    )
    review = generated_review(out, accepted, config)
    progress("audit", 95)
    audit = generate(
        verify_route,
        PROMPTS["audit"] + " Echo the predicate slug on each accepted typed edge. Verify each relation and "
        "its direction using the cited triplets. Return approved type IDs in types and approved immediate "
        "subclass links in parents [{child,parent}]. Reject a typed concept when its class assignment is unsupported.",
        {
            "concepts": review["concepts"],
            "edges": review["edges"],
            "intro": review["intro"],
            "types": review.get("types", []),
        },
        language,
        cwd=config.get("workspace"),
    )
    accepted_ids = audit.get("concepts", [])
    kept = {i for i in accepted_ids if isinstance(i, str)} if isinstance(accepted_ids, list) else set()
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
    if not review["concepts"]:
        raise providers.ProviderError("The audit could not confirm any synthesized concept")
    finish_ontology(review, audit)
    review.update(
        origin="model",
        notes=unresolved,
        inspected=inspected,
        omitted=omitted + [p["id"] for p, _ in pairs[REVIEW_LIMIT:]],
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
    title = config["settings"].get("localizedTitle", {}).get(language, config["title"])
    text = [
        "# " + (review["title"] if review else title),
        "",
        review.get("intro", "") if review else "",
        "",
    ]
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

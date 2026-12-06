const stopWords = new Set((
  "about after against all also always among and are based because been before being between both but can can't cannot could didn't does doesn't during each for from going had has have how into isn't its may more most new not one only other our out over same should than that the their them then these they this those through thus two under understanding upon use used using very was were what when where which while who will with within wouldn't would study studies paper papers article articles result results provide shows presented approach proposed method methods compared comparing examined evaluated evaluate tested testing " +
  "без более был была были было быть вам вас весь все всего всей где для если еще или как какие когда кого которой которую который кто лишь между мой нам нас наш него нее нет ним них она они оно под при про сам себя свои так также такой там тех того тоже том тот уже чем что чтобы эта эти это этом статьи статья работа работы результаты исследование исследования предложен предложена рассматривается сравнивается оценили"
).split(" "));
const words = /[\p{L}\p{N}]+(?:[-‑–'’][\p{L}\p{N}]+)*/gu;
const definition = /^\s*(?:(?:is|are|means|refers to|denotes|это|означает|называется|представляет собой)(?=\s|$)|[—–]\s)/iu;
const keyOf = word => word.normalize("NFKC").toLowerCase().replaceAll("ё","е").replace(/[‑–]/g,"-").replaceAll("’","'");
const singular = word => /^[a-z]{5,}s$/.test(word) && !/(?:ss|us|is|ics|ies)$/.test(word) ? word.slice(0,-1) : word;
const ranked = (a,b) => b.score - a.score || a.id.localeCompare(b.id);

function phrases(paper, language) {
  const found = new Map();
  const abstract = paper.abstract || paper.summaries?.[language] || paper.summaries?.en || "";
  // shortcut: extract from metadata during triage; verified full-text terms come from the review build.
  const parts = [[paper.title,"title"], ...abstract.slice(0,3200).split(/(?<=[.!?;])\s+|\n+/u).map(text => [text,"abstract"])];
  for (const [part,kind] of parts) {
    const text = part.trim().replace(/\s+/gu," ");
    let run = [];
    for (const match of text.matchAll(words)) {
      const word = match[0], key = keyOf(word), previous = run.at(-1);
      if (previous && !/^\s+$/u.test(text.slice(previous.index + previous[0].length,match.index))) run = [];
      if (!/\p{L}/u.test(word) || stopWords.has(key) || (word.length < 3 && !/^[A-Z]{2}$/.test(word))) {
        run = [];
        continue;
      }
      run = [...run.slice(-2),match];
      for (let size=1; size<=run.length; size++) {
        const group = run.slice(-size), keys = group.map(item => keyOf(item[0]));
        keys[size-1] = singular(keys[size-1]);
        const id = keys.join(" ");
        const title = group.map(item=>item[0]).join(" ");
        const priority = kind === "title" ? 0 : definition.test(text.slice(match.index+word.length)) ? 2 : 1;
        const score = (kind === "title" ? 3 : 1) * (size === 2 ? 2 : size === 3 ? 1.5 : 1);
        const existing = found.get(id);
        if (existing) existing.score += score;
        if (existing && existing.priority >= priority) continue;
        const start = Math.max(0,group[0].index - 80), end = Math.min(text.length,match.index+word.length+180);
        const quote = (start ? "…" : "") + text.slice(start,end).trim() + (end < text.length ? "…" : "");
        found.set(id,{id,title,source:{paper:paper.id,quote,kind,priority},priority,score:existing?.score ?? score});
      }
    }
  }
  return [...found.values()].sort(ranked).slice(0,24);
}

export function selectionTermGraph(papers, language) {
  const terms = new Map(), paperTerms = [];
  for (const paper of papers) {
    if (paper.status !== "include") continue;
    const candidates = phrases(paper,language);
    paperTerms.push(candidates);
    for (const {id,title,source,score,priority} of candidates) {
      if (!terms.has(id)) terms.set(id,{id,title,sources:[],score:0,priority});
      const term = terms.get(id);
      term.sources.push(source);
      term.score += Math.min(score,14) + 3;
      if (priority > term.priority) Object.assign(term,{title,priority});
    }
  }
  const redundant = new Set();
  for (const phrase of terms.values()) {
    const parts = phrase.id.split(" ");
    if (parts.length === 1) continue;
    for (const id of parts.map(singular)) {
      const single = terms.get(id);
      if (single && phrase.score >= single.score && phrase.sources.length === single.sources.length &&
          phrase.sources.every((source,i) => source.paper === single.sources[i].paper)) redundant.add(id);
    }
  }
  const nodes = [...terms.values()].filter(term => !redundant.has(term.id)).sort(ranked).slice(0,24);
  const visible = new Set(nodes.map(term => term.id)), links = new Map();
  for (const candidates of paperTerms) {
    const ids = candidates.filter(term => visible.has(term.id)).slice(0,6).map(term => term.id).sort();
    for (let i=0; i<ids.length; i++) {
      for (const target of ids.slice(i+1)) {
        const source = ids[i];
        if (` ${target} `.includes(` ${source} `) || ` ${source} `.includes(` ${target} `)) continue;
        const key = `${source}\0${target}`;
        const edge = links.get(key) || {source,target,kind:"related",count:0};
        edge.count++;
        links.set(key,edge);
      }
    }
  }
  return {nodes,edges:[...links.values()]};
}

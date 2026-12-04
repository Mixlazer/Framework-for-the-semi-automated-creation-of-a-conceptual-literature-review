import seed from "../examples/hallucinations.json" with {type:"json"};

export const corpus = new Set(["include", "external"]);
export const statuses = new Set(["inbox", ...corpus,"exclude","later"]);

export class Problem extends Error {
  constructor(message, status=400) {
    super(message);
    this.status = status;
  }
}

export function string(value, limit) {
  return typeof value === "string" ? value.trim().slice(0,limit) : "";
}

export function localized(project, field) {
  const key = "localized" + field[0].toUpperCase() + field.slice(1);
  return project.settings[key]?.[project.language] || project[field];
}

export async function provision(db, owner) {
  const starter = {
    project: {title:seed.title.ru, question:seed.question.ru, language:"ru",
      settings:{localizedTitle:seed.title,localizedQuestion:seed.question}},
    papers:seed.papers.map(p => ({...p, note:""})), links:seed.links, decisions:[],
    reviews:Object.fromEntries(Object.entries(seed.reviews).map(([lang, data]) =>
      [lang,{...data,revision:0,origin:"curated"}])),
  };
  await db.prepare("INSERT OR IGNORE INTO workspace_project(owner,seed_slot,data) VALUES(?,1,?)")
    .bind(owner, JSON.stringify(starter)).run();
}

export async function projects(db, owner) {
  const result = await db.prepare(
    "SELECT id, data ->> '$.project.title' AS title, data ->> '$.project.language' AS language FROM workspace_project WHERE owner=? ORDER BY id"
  ).bind(owner).all();
  return result.results;
}

export async function readProject(db, owner, id) {
  let row = await db.prepare("SELECT * FROM workspace_project WHERE owner=? AND id=?").bind(owner,id).first();
  if (!row && id === 1) {
    await provision(db, owner);
    row = await db.prepare("SELECT * FROM workspace_project WHERE owner=? AND seed_slot=1").bind(owner).first();
  }
  if (!row) throw new Problem("Project not found", 404);
  const state = JSON.parse(row.data);
  state.project.id = row.id;
  state.project.revision = row.revision;
  return {row,state};
}

export async function createProject(db, owner, project) {
  const initial = {project,papers:[],links:[],decisions:[],reviews:{}};
  const created = await db.prepare("INSERT INTO workspace_project(owner,data) VALUES(?,?) RETURNING id")
    .bind(owner,JSON.stringify(initial)).first();
  return created.id;
}

export async function updateProject(db, owner, id, callback) {
  for (let attempt=0; attempt<6; attempt++) {
    const {row,state} = await readProject(db,owner,id);
    const value = callback(state);
    const raw = JSON.stringify(state);
    if (new TextEncoder().encode(raw).byteLength > 1_300_000) {
      throw new Problem("The project has reached its storage limit", 413);
    }
    const result = await db.prepare(
      "UPDATE workspace_project SET revision=?,row_version=row_version+1,data=? WHERE owner=? AND id=? AND row_version=?"
    ).bind(state.project.revision,raw,owner,row.id,row.row_version).run();
    if (result.meta.changes === 1) return value;
  }
  throw new Problem("Project changed concurrently. Retry the action.",409);
}

export function activeReview(state) {
  const review = state.reviews[state.project.language];
  return review ? {...review,stale:review.revision !== state.project.revision} : null;
}

export function locate(state, id) {
  const paper = state.papers.find(p => p.id === id);
  if (!paper) throw new Problem("Publication not found", 404);
  return paper;
}

function ids(item) {
  return [...new Set([item.id,item.doi?.toLowerCase(),item.arxiv?.replace(/v\d+$/i,""),item.openalex,item.s2].filter(Boolean))];
}

function titleKey(text) {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu,"");
}

export function putPaper(state, paper) {
  const aliases = ids(paper);
  const title = titleKey(paper.title);
  const position = state.papers.findIndex(p => ids(p).some(a => aliases.includes(a)) || (title && titleKey(p.title) === title));
  if (position === -1) {
    if (state.papers.length >= 400) throw new Problem("The project has reached its 400-publication limit", 413);
    state.papers.push({...paper,status:"inbox",note:""});
    return paper.id;
  }
  const old = state.papers[position];
  const merged = {...old,...Object.fromEntries(Object.entries(paper).filter(([,v]) => v !== null && v !== undefined && v !== "")),
    id:old.id,status:old.status,note:old.note,
    summaries:{...old.summaries,...paper.summaries},triage:{...old.triage,...paper.triage}};
  if (paper.abstract && !paper.abstractIsExcerpt) delete merged.abstractIsExcerpt;
  if (corpus.has(old.status) && (old.abstract !== merged.abstract || old.url !== merged.url)) state.project.revision++;
  state.papers[position] = merged;
  return old.id;
}

export function putLinks(state, links, aliases) {
  const pairs = new Set(state.links.map(e => [e.source,e.target,e.kind].join("\u0000")));
  let count = 0;
  for (const link of links) {
    let source = aliases.get(link.source), target = aliases.get(link.target);
    if (!source || !target || source === target) continue;
    if (link.kind === "related" && source > target) [source,target] = [target,source];
    const key = [source,target,link.kind].join("\u0000");
    if (pairs.has(key)) continue;
    pairs.add(key);
    state.links.push({...link,source,target});
    count++;
  }
  return count;
}

export function decide(state, id, status, note) {
  if (!statuses.has(status)) throw new Problem("Invalid status");
  const paper = locate(state,id);
  if (status === paper.status && note === paper.note) return;
  if (status !== paper.status && [status,paper.status].some(s => corpus.has(s))) state.project.revision++;
  state.decisions.unshift({paper:id,new_status:status,old_status:paper.status,old_note:paper.note,
    created:new Date().toISOString()});
  if (state.decisions.length > 300) state.decisions.pop();
  Object.assign(paper,{status,note});
}

export function undo(state) {
  const last = state.decisions.shift();
  if (!last) return;
  const paper = locate(state,last.paper);
  if (last.old_status !== paper.status && [last.old_status,paper.status].some(s => corpus.has(s))) state.project.revision++;
  Object.assign(paper,{status:last.old_status,note:last.old_note});
}

export function idOf(value) {
  if ((typeof value !== "string" && typeof value !== "number") || !/^\d+$/.test(String(value))) {
    throw new Problem("Invalid project ID");
  }
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id < 1) throw new Problem("Invalid project ID");
  return id;
}

export function urlOf(value) {
  let url;
  try { url = new URL(value); } catch { throw new Problem("Enter a valid HTTPS URL"); }
  if (url.protocol !== "https:" || url.username || url.password) throw new Problem("Enter a valid HTTPS URL");
  return url;
}

export async function digest(text) {
  const value = await crypto.subtle.digest("SHA-256",new TextEncoder().encode(text));
  return [...new Uint8Array(value)].map(b => b.toString(16).padStart(2,"0")).join("");
}

export async function sourceOf(db, projectId, paper, version="") {
  const row = version ? await db.prepare(
    "SELECT digest,data FROM workspace_source WHERE project=? AND paper=? AND digest=?"
  ).bind(projectId,paper.id,version).first() : await db.prepare(
    "SELECT digest,data FROM workspace_source WHERE project=? AND paper=? ORDER BY saved_at DESC,rowid DESC LIMIT 1"
  ).bind(projectId,paper.id).first();
  if (row) return {...JSON.parse(row.data),version:row.digest};
  const fallback = {kind:paper.abstractIsExcerpt?"excerpt":"abstract",url:paper.url,
    blocks:paper.abstract?[{id:"abstract",text:paper.abstract}]:[]};
  const key = await digest(JSON.stringify(fallback));
  if (version && key !== version) throw new Problem("Source version is no longer available locally",404);
  return {...fallback,version:key};
}

export async function saveSource(db, owner, projectId, paperId, clean, expectedRevision=null) {
  const {state} = await readProject(db,owner,projectId);
  const paper = locate(state,paperId);
  if (expectedRevision!==null && state.project.revision!==expectedRevision) {
    throw new Problem("The corpus changed during import",409);
  }
  const version = await digest(JSON.stringify(clean));
  const latest = await sourceOf(db,state.project.id,paper);
  if (latest.version === version) return {...clean,version,projectRevision:state.project.revision};
  const results = await db.batch([
    db.prepare(`INSERT INTO workspace_source(project,paper,digest,saved_at,data)
                SELECT id,?,?,?,? FROM workspace_project WHERE owner=? AND id=? AND (? IS NULL OR revision=?)
                ON CONFLICT(project,paper,digest) DO UPDATE SET saved_at=excluded.saved_at`)
      .bind(paperId,version,new Date().toISOString(),JSON.stringify(clean),owner,state.project.id,expectedRevision,expectedRevision),
    db.prepare(`UPDATE workspace_project SET row_version=row_version+1,
      revision=revision+CASE WHEN EXISTS(
        SELECT 1 FROM json_each(workspace_project.data,'$.papers')
        WHERE json_extract(value,'$.id')=? AND json_extract(value,'$.status') IN ('include','external')
      ) THEN 1 ELSE 0 END WHERE owner=? AND id=? AND (? IS NULL OR revision=?) RETURNING revision`)
      .bind(paperId,owner,state.project.id,expectedRevision,expectedRevision),
  ]);
  if (results[0].meta.changes !== 1) throw new Problem("The corpus changed during import",409);
  return {...clean,version,projectRevision:results[1].results[0].revision};
}

export function blocksFrom(text) {
  const blocks = [];
  for (const [page, content] of text.split("\f").entries()) {
    for (const [index, raw] of content.split(/\n\s*\n/).entries()) {
      const value = raw.replace(/\s+/gu," ").trim();
      for (let offset=0; offset<value.length; offset+=2000) {
        blocks.push({id:`p${page+1}-${index+1}${offset ? "-" + (offset/2000+1) : ""}`,
          page:page+1,text:value.slice(offset,offset+2000)});
        if (blocks.length === 600) return blocks;
      }
    }
  }
  return blocks;
}

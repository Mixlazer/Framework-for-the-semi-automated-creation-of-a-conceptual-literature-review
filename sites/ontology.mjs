export const slug = value => typeof value==="string" && /^[a-z0-9][a-z0-9-]{0,60}$/.test(value) ? value : "";
const records = value => Array.isArray(value)?value.slice(0,80).filter(row=>row && typeof row==="object"):[];

export function typedTriplet(row) {
  const fields=["subject","subjectType","relation","object","objectType"];
  if (!fields.every(key=>typeof row?.[key]==="string" && row[key].trim() && row[key].trim().length<=140)) return null;
  return Object.fromEntries(fields.map(key=>[key,row[key].trim()]));
}

export function argumentProfiles(claims) {
  const profiles=new Map();
  for (const {triple} of claims) {
    if (!triple) continue;
    for (const [type,role] of [[triple.subjectType,"subject"],[triple.objectType,"object"]]) {
      if (!profiles.has(type)) profiles.set(type,new Map());
      const profile=profiles.get(type), key=role+": "+triple.relation.toLowerCase();
      profile.set(key,(profile.get(key)||0)+1);
    }
  }
  return Object.fromEntries([...profiles].map(([type,profile])=>[type,Object.fromEntries(profile)]));
}

export function proposedTypes(value) {
  const types=new Map();
  for (const row of records(value).slice(0,24)) {
    const id=slug(row.id), label=typeof row.label==="string"?row.label.trim().slice(0,140):"";
    if (id && label && !types.has(id)) types.set(id,{id,label,parent:slug(row.parent)});
  }
  return types;
}

export function finishOntology(review,audit) {
  const approved=new Set(Array.isArray(audit.types)?audit.types.map(slug):[]);
  const types=new Map((review.types||[]).filter(row=>approved.has(row.id)).map(row=>[row.id,row]));
  delete review.types;
  const pairs=new Set(records(audit.parents).map(row=>JSON.stringify([slug(row.child),slug(row.parent)])));
  const parents=new Map();
  function lineage(id) {
    const path=[id];
    while (parents.has(path.at(-1))) path.push(parents.get(path.at(-1)));
    return path;
  }
  for (const id of [...types.keys()].sort()) {
    const parent=types.get(id).parent;
    if (types.has(parent)&&pairs.has(JSON.stringify([id,parent]))&&!lineage(parent).includes(id)) parents.set(id,parent);
  }
  const entities=new Map();
  for (const concept of review.concepts) {
    if (types.has(concept.classId)) entities.set(concept.id,lineage(concept.classId));
    else delete concept.classId;
  }
  review.edges=review.edges.filter(e=>!e.predicate||entities.has(e.source)&&entities.has(e.target));
  if (!entities.size) return review;
  const groups=new Map(), totals=new Map();
  for (const {source,target,predicate,label} of review.edges) {
    if (!predicate) continue;
    const a=entities.get(source), b=entities.get(target), key=JSON.stringify([predicate,a.at(-1),b.at(-1)]);
    if (!groups.has(key)) groups.set(key,[]);
    groups.get(key).push({a,b,predicate,label});
    totals.set(predicate,(totals.get(predicate)||0)+1);
  }
  const common=paths=>paths[0].find(id=>paths.every(path=>path.includes(id)));
  review.ontology={
    types:[...types.values()].map(row=>({...row,parent:parents.get(row.id)||null})),
    signatures:[...groups.values()].map(group=>{
      const {predicate,label}=group[0];
      return {predicate,label,domain:common(group.map(row=>row.a)),range:common(group.map(row=>row.b)),
        support:group.length,confidence:group.length/totals.get(predicate)};
    }),
  };
  return review;
}

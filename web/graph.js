import {icon} from "./icons.js";

const WIDTH = 880;
const HEIGHT = 620;
export const GRAPH_NODE_LIMIT = 125;

export const esc = value => String(value ?? "").replace(/[&<>"']/g, c => ({
  "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;",
})[c]);

function layout(nodes, edges) {
  const size = nodes.length;
  const centerX = WIDTH / 2, centerY = HEIGHT / 2;
  const coords = new Map(nodes.map((n, i) => {
    const angle = i * Math.PI * (3 - Math.sqrt(5));
    const radius = Math.sqrt((i + 1) / size);
    return [n.id, {x: centerX + Math.cos(angle) * radius * 280, y: centerY + Math.sin(angle) * radius * 204, dx: 0, dy: 0}];
  }));
  const points = [...coords.values()];
  if (size === 1) return new Map([[nodes[0].id, {x:centerX,y:centerY}]]);
  for (let iteration = 0; iteration < 108; iteration++) {
    for (const p of points) {
      p.dx = (centerX - p.x) * .006;
      p.dy = (centerY - p.y) * .009;
    }
    const repulsion = size > 38 ? 9700 : 12500;
    for (let i = 0; i < size; i++) {
      const a = points[i];
      for (let j = i + 1; j < size; j++) {
        const b = points[j], dx = a.x - b.x, dy = a.y - b.y;
        if (size <= 24 && Math.abs(dx)<212 && Math.abs(dy)<40) {
          const push = (dy<0 ? -1 : 1)*(41-Math.abs(dy))*.38;
          a.dy+=push; b.dy-=push;
        }
        const distSquared = Math.max(144, dx * dx + dy * dy);
        const strength = repulsion / (distSquared * Math.sqrt(distSquared));
        a.dx += dx * strength; a.dy += dy * strength;
        b.dx -= dx * strength; b.dy -= dy * strength;
      }
    }
    for (const link of edges) {
      const a = coords.get(link.source), b = coords.get(link.target);
      if (!a || !b) continue;
      const dx = a.x - b.x, dy = a.y - b.y;
      const dist = Math.max(1, Math.hypot(dx, dy));
      const force = (dist - (size > 38 ? 75 : 125)) * .026;
      a.dx -= dx / dist * force; a.dy -= dy / dist * force;
      b.dx += dx / dist * force; b.dy += dy / dist * force;
    }
    const gain = .85 - iteration * .005;
    for (const p of points) {
      p.x = Math.min(WIDTH - 108, Math.max(105, p.x + gain * p.dx));
      p.y = Math.min(HEIGHT - 90, Math.max(49, p.y + gain * p.dy));
    }
  }
  // Small graphs otherwise collapse into a cluster at the center of the canvas.
  const extent = key => points.map(p=>p[key]);
  for (const [key,center,span] of [["x",centerX,630],["y",centerY-12,400]]) {
    const min=Math.min(...extent(key)), max=Math.max(...extent(key));
    const scale=Math.min(2.5,span/Math.max(1,max-min));
    for (const p of points) p[key]=center+(p[key]-(min+max)/2)*scale;
  }
  if (size <= 38) separateLabels(points);
  return coords;
}

// Keep the free layout wherever possible. For a crowded graph reserve one
// staggered slot per caption so later nodes cannot run out of space.
function separateLabels(points) {
  const collides = (a,b) => Math.abs(a.x-b.x)<210 && Math.abs(a.y-b.y)<46;
  if (!points.some((p,i) => points.slice(i+1).some(q=>collides(p,q)))) return;
  const slots = Array.from({length:40},(_,i) => ({
    x:125 + i%4*210 + 21*Math.sin(Math.floor(i/4)*2.4),
    y:66 + Math.floor(i/4)*51 + 2.4*Math.cos(i),
  }));
  for (const point of points) {
    const distance = slot => (point.x-slot.x)**2 + (point.y-slot.y)**2;
    const best = slots.reduce((a,b) => distance(a)<distance(b) ? a : b);
    Object.assign(point,best);
    slots.splice(slots.indexOf(best),1);
  }
}

function label(title) {
  const words = [...title];
  return words.length > 27 ? words.slice(0, 25).join("").trimEnd() + "…" : title;
}

// Separate neighbors into two columns so edges meet only at the selected concept.
function neighborhood(nodes, focus, compact, height) {
  const x = compact ? 48 : WIDTH / 2, y = height / 2;
  const coords = new Map([[focus,{x,y}]]);
  const neighbors = nodes.filter(n => n.id !== focus);
  neighbors.forEach((node,i)=>{
    if (compact) {
      coords.set(node.id,{x:148,y:y+(i-(neighbors.length-1)/2)*44,side:1});
      return;
    }
    const side = i % 2, count = Math.ceil((neighbors.length-side)/2);
    const step = Math.min(175,450/Math.max(1,count-1));
    coords.set(node.id,{x:x+(side ? 182 : -182), y:y+(Math.floor(i/2)-(count-1)/2)*step, side:side ? 1 : -1});
  });
  return coords;
}

export function drawGraph(nodes, edges, kind, translations, focus=null, narrow=false) {
  if (!nodes.length) return `<div class="graph-empty">${esc(translations.noGraph)}</div>`;
  const display = nodes.slice(0, GRAPH_NODE_LIMIT);
  const compact = focus && narrow;
  const height = compact ? Math.max(392, 110+display.length*44) : HEIGHT;
  const width = compact ? 400 : WIDTH;
  const coords = focus ? neighborhood(display,focus,compact,height) : layout(display, edges);
  const degree = new Map();
  for (const e of edges) {
    degree.set(e.source, (degree.get(e.source) || 0) + 1);
    degree.set(e.target, (degree.get(e.target) || 0) + 1);
  }
  const pair = e => JSON.stringify([e.source,e.target].sort());
  const citations = new Set(edges.filter(e=>e.kind==="cites").map(pair));
  const lines = edges.map(e => {
    const a = coords.get(e.source), b = coords.get(e.target);
    if (!a || !b) return "";
    const dx = b.x - a.x, dy = b.y - a.y, dist = Math.max(1, Math.hypot(dx, dy));
    const stop = e.kind === "related" ? 9 : 16;
    const related = e.kind === "related";
    const attrs = `class="graph-line ${related?"related":""}" data-from="${esc(e.source)}" data-to="${esc(e.target)}"`;
    const title = `<title>${esc(e.label || (e.kind === "cites" ? translations.graphCites : translations.graphRelated))}${e.origin ? " · " + esc(e.origin) : ""}</title>`;
    const x2 = b.x - stop * dx / dist, y2 = b.y - stop * dy / dist;
    // Use a separate curve when the same pair has both a citation and a topic link.
    if (related && citations.has(pair(e))) {
      const curve = Math.min(42,dist*.25)/dist;
      const cx = (a.x+b.x)/2 - dy*curve, cy = (a.y+b.y)/2 + dx*curve;
      return `<path ${attrs} fill="none" d="M${a.x} ${a.y} Q${cx} ${cy} ${x2} ${y2}">${title}</path>`;
    }
    return `<line ${attrs} x1="${a.x}" y1="${a.y}" x2="${x2}" y2="${y2}" ${related ? "" : 'marker-end="url(#arrival)"'}>${title}</line>`;
  }).join("");
  const points = display.map(n => {
    const {x,y,side=0} = coords.get(n.id), r = Math.min(12, 6 + (degree.get(n.id) || 0) * .68);
    const anchor = side === 1 ? "start" : side === -1 ? "end" : "middle";
    const center = n.id === focus && !compact;
    return `<g class="graph-node" role="button" tabindex="0" aria-label="${esc(n.title)}" aria-pressed="false" data-node="${esc(n.id)}" data-status="${esc(n.status)}" transform="translate(${x.toFixed(1)} ${y.toFixed(1)})">
      <title>${esc(n.title)}${n.year ? " · " + esc(n.year) : ""}</title><circle class="node-hit" fill="transparent" r="22" vector-effect="non-scaling-stroke"/><circle class="node-dot" r="${r}"/>
      ${center ? '<rect class="focus-caption" y="32" height="30" rx="8"/>' : ""}
      <text class="node-label" ${compact && !side ? 'transform="rotate(-90)"' : ""} x="${side*(r+8)}" y="${side ? 5 : compact ? -21 : center ? 53 : r+18}" text-anchor="${anchor}">${esc(label(n.label || n.title))}</text></g>`;
  }).join("");
  const legend = kind === "papers" ? `<div class="graph-legend"><span><b></b>${esc(translations.graphCites)}</span><span><b class="dashed"></b>${esc(translations.graphRelated)}</span></div>` : "";
  const heading = {papers:translations.paperGraph,terms:translations.termGraph}[kind] || translations.knowledge;
  const graphClass = focus ? "local-graph" : display.length > 38 ? "dense-graph" : kind === "terms" ? "term-graph" : "";
  return `<svg id="network" class="${graphClass}${compact?" compact-graph":""}" viewBox="0 0 ${width} ${height}" aria-label="${esc(heading)}">
    <defs><marker id="arrival" viewBox="0 0 8 8" refX="8" refY="4" markerUnits="userSpaceOnUse" markerWidth="13" markerHeight="13" orient="auto"><path d="M0 0L8 4 0 8 2 4Z" fill="var(--positive)"/></marker></defs>
    <g>${lines}</g><g>${points}</g></svg>
    <button type="button" class="icon-btn graph-pan" aria-pressed="false" title="${esc(translations.panGraph)}" aria-label="${esc(translations.panGraph)}">${icon("logo",16)}</button>
    <div class="graph-zoom"><button type="button" class="icon-btn" data-zoom="in" title="${esc(translations.zoomIn)}" aria-label="${esc(translations.zoomIn)}">${icon("plus",16)}</button><button type="button" class="icon-btn" data-zoom="out" title="${esc(translations.zoomOut)}" aria-label="${esc(translations.zoomOut)}">${icon("minus",16)}</button><button type="button" class="icon-btn" data-zoom="reset" title="${esc(translations.resetZoom)}" aria-label="${esc(translations.resetZoom)}">${icon("refresh",16)}</button></div>${legend}`;
}

export function bindGraph(root, select, camera) {
  const svg = root.querySelector("#network");
  if (!svg) return;
  const {width,height} = svg.viewBox.baseVal;
  const caption = svg.querySelector(".focus-caption");
  if (caption) {
    const fit = () => {
      const w = caption.nextElementSibling.getComputedTextLength()+24;
      caption.setAttribute("x",-w/2);
      caption.setAttribute("width",w);
    };
    fit();
    if (document.fonts.status !== "loaded") document.fonts.ready.then(fit);
  }
  let pan = null;
  let captured = false;
  function show() {
    svg.setAttribute("viewBox", [camera.x, camera.y, width / camera.zoom, height / camera.zoom].join(" "));
  }
  function zoom(factor) {
    if (!factor) {
      Object.assign(camera, {x:0,y:0,zoom:1});
    } else {
      const next = Math.max(.65, Math.min(3.2, camera.zoom * factor));
      camera.x += width / camera.zoom / 2 - width / next / 2;
      camera.y += height / camera.zoom / 2 - height / next / 2;
      camera.zoom = next;
    }
    show();
  }
  show();
  root.querySelectorAll("[data-zoom]").forEach(b => b.addEventListener("click", () => {
    zoom(({in:1.26,out:1/1.26,reset:0})[b.dataset.zoom]);
  }));
  root.querySelector(".graph-pan").addEventListener("click", event => {
    const active = svg.classList.toggle("touch-pan");
    event.currentTarget.setAttribute("aria-pressed", String(active));
  });
  svg.addEventListener("wheel", event => {
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    zoom(event.deltaY < 0 ? 1.15 : 1 / 1.15);
  }, {passive:false});
  svg.addEventListener("pointerdown", event => {
    // Some webviews report a fine pointer even while delivering touch events.
    if (event.pointerType === "touch") svg.classList.add("touch-input");
    if (event.button !== 0 || event.target.closest("[data-node]") ||
        (event.pointerType === "touch" && !svg.classList.contains("touch-pan"))) return;
    pan = {x:event.clientX,y:event.clientY,id:event.pointerId};
    captured = true;
    svg.setPointerCapture(event.pointerId);
    svg.classList.add("panning");
  });
  svg.addEventListener("pointermove", event => {
    if (!pan || pan.id !== event.pointerId) return;
    const rect = svg.getBoundingClientRect();
    const scale = Math.min(rect.width / width, rect.height / height) * camera.zoom;
    camera.x += (pan.x - event.clientX) / scale;
    camera.y += (pan.y - event.clientY) / scale;
    Object.assign(pan, {x:event.clientX, y:event.clientY});
    show();
  });
  for (const type of ["pointerup", "pointercancel"]) svg.addEventListener(type, () => {
    pan = null;
    svg.classList.remove("panning");
    setTimeout(() => { captured = false; },0);
  });
  svg.addEventListener("click", event => {
    const node = event.target.closest("[data-node]");
    if (node && !captured) select(node.dataset.node);
  });
  svg.addEventListener("keydown", event => {
    const node = event.target.closest("[data-node]");
    if (node && ["Enter"," "].includes(event.key)) {
      event.preventDefault();
      select(node.dataset.node);
    }
  });
}

import {bindGallery,gallery} from "./gallery.js";
import {translations} from "./i18n.js";
import {icon} from "./icons.js";
import {bindGraph, drawGraph, esc, GRAPH_NODE_LIMIT} from "./graph.js";
import {selectionTermGraph, publicationLinks, conceptMap, citationGraph} from "./selection-terms.js";

const content = document.querySelector("#content");
const top = document.querySelector("#top");
const modal = document.querySelector("#modal");
const jobBox = document.querySelector("#job");
const toast = document.querySelector("#toast");
const pages = ["board", "library", "terms", "index", "knowledge"];
const buckets = [
  {status:"exclude", direction:"left", icon:"cross"},
  {status:"include", direction:"right", icon:"check"},
  {status:"external", direction:"up", icon:"link"},
  {status:"later", direction:"down", icon:"clock"},
];
const providerNames = {
  builtin:"builtin", codex:"Codex CLI", claude:"Claude Code", opencode:"OpenCode", cursor:"Cursor",
  antigravity:"Google Antigravity", api:"api", lmstudio:"LM Studio · OpenCode", omlx:"oMLX · OpenCode",
};
const releasePage = "https://github.com/Mixlazer/Framework-for-the-semi-automated-creation-of-a-conceptual-literature-review/releases";
const cliHelp = {
  codex:["codex login","https://learn.chatgpt.com/docs/cli"],
  claude:["claude auth login","https://code.claude.com/docs/en/setup"],
  opencode:["opencode auth login","https://opencode.ai/docs/cli/providers/"],
  cursor:["agent login","https://cursor.com/docs/cli/overview"],
  antigravity:["agy","https://antigravity.google/docs/cli/install/"],
};
const localProviders = new Set(["lmstudio","omlx"]);
const catalogRequests = new WeakMap();
const catalogLabels = new WeakMap();
const catalogEfforts = new WeakMap();
const codexEfforts = ["none","minimal","low","medium","high","xhigh","max","ultra"];
const topics = new Map();
const jobTopics = new Set();
const pollingTopics = new Set();
const topicNavigation = new Map();
const graphKeys = new WeakMap();
const paperListMarkup = new WeakMap();
const isDiscovery = kind => kind === "discover" || kind === "research";
const navigationDefaults = () => ({
  page:"board", concept:null, selectedPaper:null, selectedTerm:null, selectedDraftTerm:null, mapLayer:null,
  paperQuery:"", searchQuery:"", searchResult:null, answer:null,
  camera:{library:{x:0,y:0,zoom:1},terms:{x:0,y:0,zoom:1},knowledge:{x:0,y:0,zoom:1}},
});
const providerUrls = {lmstudio:"http://127.0.0.1:1234/v1", omlx:"http://127.0.0.1:8000/v1"};
const brandIcons = new Set(["codex","claude","opencode","cursor","antigravity","lmstudio","omlx"]);
const themeSystem = matchMedia("(prefers-color-scheme: dark)");
const memo = (key, fallback) => {
  try { return localStorage.getItem("review-" + key) || fallback; } catch { return fallback; }
};
function remember(key, value) {
  try { localStorage.setItem("review-" + key, value); } catch { /* private browser session */ }
}
const view = {
  project: Number(new URLSearchParams(location.search).get("project") || memo("project", "1")) || 1,
  language:memo("language","ru") === "en" ? "en" : "ru", ...navigationDefaults(),
  theme:memo("theme", themeSystem.matches ? "dark" : "light"), loading:false,
};
let state;
let toastTimer;
let historyTimer;
let historyPinned = false;
let stateRequest = 0;
let topicPollCursor = 0;
let topMarkup = "";
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
const topicResize = new ResizeObserver(() => updateTopicOverflow());
let drag = null;

const t = key => translations[view.language][key] || key;
const tr = (ru, en) => view.language === "ru" ? ru : en;
const bound = (s, n=580) => String(s ?? "").length > n ? String(s).slice(0,n - 1).trimEnd() + "…" : String(s ?? "");
const papers = () => state?.papers ?? [];
const byId = id => papers().find(p => p.id === id);
const config = () => state?.project?.settings ?? {};
const cardRoute = () => config().cards?.provider && config().cards.provider !== "builtin" ? config().cards : config().search;
const canMakeCards = () => state.capabilities?.agentCards && ["codex","opencode"].includes(cardRoute()?.provider);
const kept = p => p && ["include","external"].includes(p.status);
const counts = status => papers().filter(p => p.status === status).length;
const undoLabel = () => t(state.decisions[0]?.noteOnly ? "undoNote" : "undo");
const description = p => p.summaries?.[view.language] || p.abstract || p.summaries?.en || t("noAbstract");
const title = () => config().localizedTitle?.[view.language] || state?.project.title || "";
const question = () => config().localizedQuestion?.[view.language] || state?.project.question || "";
const hosted = () => state?.capabilities?.hosted === true;
const mobile = window.revisionMobile;
const desktop = () => state?.capabilities?.nativeDesktop === true;
const localProjects = () => state?.capabilities?.localProjects === true;
const supportedProviders = () => hosted() ? ["builtin","api"] : Object.keys(providerNames);
const supportedEmbedders = () => state?.capabilities?.embeddings || ["lexical"];
const canVerify = () => config().verify?.provider && config().verify.provider !== "builtin";
const atHome = () => !location.hash && !new URLSearchParams(location.search).has("project");
const pageHash = (page, id) => "#" + page + (id ? "/" + encodeURIComponent(id) : "");
const titleForProvider = key => ["builtin", "api"].includes(key) ? t(key) : providerNames[key] || key;
const routeLabel = (route={}) => [titleForProvider(route.provider || "builtin"),
  route.modelLabel || route.model || (route.provider && route.provider !== "builtin" ? t("modelDefault") : ""),
  route.reasoningEffort].filter(Boolean).join(" · ");
const activeConcepts = () => (state?.review?.concepts || []).filter(c => c.evidence.some(e => kept(byId(e.paper))));
const conceptById = id => activeConcepts().find(c => c.id === id);

function external(url, label=t("source"), className="") {
  let safe;
  try { safe = new URL(url); } catch { return ""; }
  if (safe.protocol !== "https:" || safe.username || safe.password) return "";
  return `<a class="${className}" href="${esc(safe.href)}" target="_blank" rel="noopener noreferrer">${esc(label)} ${icon("external",13)}</a>`;
}
function button(label, glyph, action, classes="", extra="") {
  return `<button type="button" class="btn ${classes}" data-action="${action}" ${extra}>${glyph ? icon(glyph,16) : ""}<span>${esc(label)}</span></button>`;
}
function iconButton(label, glyph, action, extra="") {
  return `<button type="button" class="icon-btn flat" data-action="${action}" aria-label="${esc(label)}" title="${esc(label)}" ${extra}>${icon(glyph,18)}</button>`;
}
function jump(page, direction, label=t(page)) {
  return `<a class="jump ${direction}" href="${pageHash(page)}" title="${esc(label)}" aria-label="${esc(label)}">${icon(direction === "down-jump" ? "down" : direction === "prev" ? "left" : "right",24)}${direction === "down-jump" ? esc(label) : ""}</a>`;
}
function sectionHead(heading, description="", extra="", kicker="") {
  return `<div class="page-head"><div>${kicker ? `<div class="page-kicker">${esc(kicker)}</div>` : ""}<h1>${esc(heading)}</h1>${description ? `<p>${esc(description)}</p>` : ""}</div>${extra ? `<div class="page-actions">${extra}</div>` : ""}</div>`;
}

async function api(path, body=null, params={}) {
  const query = new URLSearchParams({project:view.project, ...params});
  const pdf = path==="pdf";
  const response = await fetch(`/api/${path}?${query}`, body ? {
    method:"POST", headers:{"Content-Type":pdf?"application/pdf":"application/json","X-Review-Request":"1"},
    body:pdf?body:JSON.stringify({project:view.project, ...body}),
  } : undefined);
  const data = await response.json();
  if (!response.ok) {
    if (mobile && /HTTP (401|403)\b/.test(data.error)) {
      data.error=tr("Проверьте ключ API и доступ к выбранной модели.","Check your API key and access to the selected model.");
    }
    if (mobile && /HTTP 429\b/.test(data.error)) data.error=t("quotaReached");
    const error = new Error(data.code === "invalid_paper_identifier" ? t("invalidPaperIdentifier") : data.error || t("appUnavailable"));
    error.status = response.status;
    throw error;
  }
  return data;
}

function announce(message, ms=3500) {
  toast.textContent = message;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, ms);
}
function announceSaved(result, label) {
  if (!result.workspaceWarning) return announce(label);
  if (!modal.open) return announce(t("workspaceWarning"),6800);
  const notice = document.createElement("p");
  notice.className = "state-note";
  notice.setAttribute("role","status");
  notice.textContent = t("workspaceWarning");
  modal.querySelector(".modal-content").prepend(notice);
}
async function load({incoming=false,restoreAnswer=false}={}) {
  const project = view.project;
  const request = ++stateRequest;
  const data = await api("state",null,atHome() ? {project:1,home:1} : {project});
  if (project !== view.project || request !== stateRequest || (incoming && (drag || view.loading))) return false;
  state = data;
  for (const id of data.activeJobProjects || []) jobTopics.add(id);
  if (!data.project) {
    render();
    return true;
  }
  if (data.project.id !== view.project) {
    view.project = data.project.id;
    remember("project", String(view.project));
  }
  view.language = data.project.language;
  if (view.answer?.corpusDigest !== data.lastAnswer?.corpusDigest) view.answer=null;
  if (data.workspaceWarning) announce(t("workspaceWarning"),8000);
  if (restoreAnswer && data.lastAnswer?.q && !view.searchResult &&
      (data.lastAnswer.citations || []).every(e => kept(byId(e.paper))) &&
      (!view.searchQuery || view.searchQuery === data.lastAnswer.q)) {
    view.searchQuery = data.lastAnswer.q;
    view.answer = data.lastAnswer;
  }
  document.documentElement.lang = view.language;
  document.title = t("brand") + " · " + title();
  render();
  return true;
}
async function loadProject() {
  const project = view.project;
  try {
    await load({restoreAnswer:true});
  } catch (error) {
    if (view.project !== project) return;
    if (project === 1 || error.status !== 404) throw error;
    view.project = 1;
    remember("project","1");
    const url = new URL(location.href);
    url.searchParams.delete("project");
    history.replaceState(null,"",url);
    await load({restoreAnswer:true});
  }
  await pollJobs();
}
function readHash() {
  const [page, id] = (location.hash.slice(1) || "board").split("/");
  view.page = pages.includes(page) ? page : "board";
  let decoded;
  try { decoded = id ? decodeURIComponent(id) : null; } catch { decoded = null; }
  if (view.page === "index") view.concept = decoded;
  if (view.page === "knowledge") view.selectedTerm = decoded;
  view.mapLayer = view.page === "terms" ? "mentions" : null;
  if (view.page === "terms" && decoded) view.selectedDraftTerm = decoded;
  if (view.page === "library" && decoded) {
    view.selectedPaper = decoded;
    view.paperQuery = "";
  }
}
function go(page, ident) {
  const hash = pageHash(page, ident);
  if (location.hash !== hash) location.hash = hash;
  else if (page === "library" && ident) selectPaper(ident);
  else if (page === "knowledge" && ident) selectConcept(ident);
}

function updateTopicOverflow(reveal=false) {
  const strip = top.querySelector(".topic-scroll");
  const menu = top.querySelector(".topic-overflow");
  if (!strip || !menu) return;
  const overflowing = strip.scrollWidth > strip.clientWidth + (menu.hidden ? 0 : menu.offsetWidth + 4) + 1;
  menu.hidden = !overflowing;
  if (!overflowing) menu.open = false;
  const active = reveal && strip.querySelector('[aria-selected="true"]');
  if (active) {
    const item = active.parentElement.getBoundingClientRect(), viewport = strip.getBoundingClientRect();
    if (item.right > viewport.right) strip.scrollLeft += item.right - viewport.right;
    else if (item.left < viewport.left) strip.scrollLeft -= viewport.left - item.left;
  }
}
function refreshTopicActivity() {
  for (const button of top.querySelectorAll('[data-action="switch-project"]')) {
    const active = jobTopics.has(Number(button.dataset.project));
    button.dataset.busy = String(active);
    button.querySelector(".topic-activity").setAttribute("aria-label",active ? t("topicBusy") : "");
  }
}
function deleteButton(project,label) {
  const hint = tr("Удалить проект","Delete project")+" «"+label+"»";
  return `<button type="button" class="topic-close" data-action="delete-project" data-delete-id="${project.id}" aria-label="${esc(hint)}" title="${esc(hint)}">${icon("cross",15)}</button>`;
}
function confirmDeleteProject(id) {
  const index=state.projects.findIndex(p=>p.id===id);
  if (index<0) return;
  const project=state.projects[index], next=state.projects[index+1] || state.projects[index-1];
  const home=!state.project;
  dialog(tr("Удалить проект?","Delete project?"),`<form id="delete-project-form">
    <p><strong>#${id} · ${esc(project.title)}</strong></p>
    <p>${tr("Из приложения будут удалены статьи, решения по отбору и обзор этого проекта. Отменить удаление нельзя.","This removes the project's papers, screening decisions and review from the app. You cannot undo this action.")}</p>
    ${hosted()?"":`<p>${tr("Папка проекта и файлы на диске сохранятся.","The project folder and files on disk will be kept.")}</p>`}
    ${formFooter(tr("Удалить проект","Delete project"))}</form>`);
  bindForm("#delete-project-form",async()=>{
    await api("delete-project",{project:id,confirmTitle:project.title});
    modal.close();
    if (bibliography?.project===id) { bibliography=null; graphData={nodes:[],edges:[]}; }
    topics.delete(id);
    jobTopics.delete(id);
    if (!home && id===view.project && next) await switchProject(next.id);
    else if (!home && id===view.project) {
      history.replaceState(null,"",location.pathname);
      Object.assign(view,navigationDefaults(),{project:1,loading:false});
      remember("project","1");
      await load();
    } else await load();
    topicNavigation.delete(id);
    if (home && state.projects.length) openProjectList();
    announce(tr("Проект удалён","Project deleted"));
  });
}
function renderTop() {
  const topic = (project, menu=false) => {
    const selected = project.id === view.project;
    const duplicate = state.projects.some(p=>p.id!==project.id && p.title===project.title);
    const label = (duplicate ? "#" + project.id + " · " : "") + (selected ? title() : project.title);
    return `<div class="topic-with-close" role="presentation"><button type="button" class="${menu ? "topic-menu-item" : "topic-tab"}" data-action="switch-project" data-project="${project.id}"
      ${menu ? `aria-current="${selected}"` : `role="tab" aria-selected="${selected}" aria-controls="content" tabindex="${selected ? 0 : -1}"`}
      title="${esc(label)}"><i class="topic-activity" role="img"></i><span>${esc(label)}</span></button>${deleteButton(project,label)}</div>`;
  };
  const markup = `<div class="topbar"><a class="brand" href="./" title="${esc(t("home"))}"><span class="brand-mark">${icon("logo",18)}</span>${esc(t("brand"))}</a>
    <div class="topic-strip" aria-label="${esc(t("topicTabs"))}">
      <div class="topic-scroll" role="tablist" aria-label="${esc(t("topicTabs"))}">${state.projects.map(p => topic(p)).join("")}</div>
      ${iconButton(t("newProject"),"plus","new-project")}
      <details class="topic-overflow" hidden><summary aria-label="${esc(t("allTopics"))}" title="${esc(t("allTopics"))}">${icon("down",16)}</summary>
        <div class="topic-menu">${state.projects.map(p => topic(p,true)).join("")}</div></details>
    </div>
    <nav class="top-tabs" aria-label="${esc(t("contents"))}">${["board","library","index"].map(p => `<a href="#${p}" ${view.page === p || ["knowledge","terms"].includes(view.page) && p === "index" ? 'aria-current="page"' : ""}>${esc(t(p))}</a>`).join("")}</nav>
    <div class="top-actions"><button class="theme-switch" type="button" role="switch" aria-checked="${view.theme === "dark"}" data-action="theme" aria-label="${esc(t("theme"))}" title="${esc(t("theme"))}">
      <span class="theme-track"><span class="theme-thumb">${icon(view.theme === "dark" ? "moon" : "sun",11)}</span></span></button>
    ${iconButton(t("journal"),"journal","journal")}${iconButton(t("settings"),"gear","settings")}</div></div>`;
  if (markup !== topMarkup) {
    topMarkup = markup;
    topicResize.disconnect();
    top.innerHTML = markup;
    topicResize.observe(top.querySelector(".topic-strip"));
    updateTopicOverflow(true);
  }
  refreshTopicActivity();
}
async function switchProject(project) {
  if (!Number.isInteger(project) || project <= 0 || (state?.project && project === view.project)) return;
  topicNavigation.set(view.project, Object.fromEntries(Object.keys(navigationDefaults()).map(key => [key,view[key]])));
  if (modal.open) modal.close();
  drag = null;
  const page = view.page, saved = topicNavigation.get(project);
  Object.assign(view, navigationDefaults(), saved, {project, page, loading:false});
  remember("project", String(project));
  const url = new URL(location.href);
  url.searchParams.set("project", String(project));
  url.hash = pageHash(page, {library:view.selectedPaper,terms:view.selectedDraftTerm,index:view.concept,knowledge:view.selectedTerm}[page]);
  history.replaceState(null, "", url);
  state = null;
  jobBox.hidden = true;
  content.innerHTML = `<p class="initial">${esc(t("loading"))}</p>`;
  await loadProject();
}
function renderWelcome() {
  topMarkup = "";
  topicResize.disconnect();
  jobBox.hidden = true;
  document.querySelector("#footer").replaceChildren();
  view.page = "board";
  document.documentElement.lang = view.language;
  document.title = t("brand");
  content.parentElement.dataset.page = "welcome";
  top.innerHTML = `<div class="topbar"><span class="brand"><span class="brand-mark">${icon("logo",18)}</span>${esc(t("brand"))}</span>
    ${button(tr("English","Русский"),"","welcome-language","","lang="+tr("en","ru"))}</div>`;
  content.innerHTML = `<section class="welcome">
    <svg class="welcome-figure" viewBox="0 0 310 96" fill="none" stroke="currentColor" aria-hidden="true">
      <path d="M56 48C94 48 109 23 146 23M56 48C94 48 109 74 146 74M158 23Q217 23 252 48M158 74Q217 74 252 48" stroke-dasharray="3 4"/>
      <g fill="var(--paper)" stroke-width="1.6" stroke-linejoin="round">
        <rect x="17" y="24" width="36" height="48" rx="4" transform="rotate(-15 35 48)"/>
        <rect x="25" y="24" width="36" height="48" rx="4"/>
        <path d="M32 36H53M32 43H48M32 53H53M32 60H45M122 44L153 22 184 46 154 74 122 44 156 46 184 46M153 22L154 74"/>
        <circle cx="153" cy="22" r="7"/><circle cx="122" cy="44" r="5"/><circle cx="184" cy="46" r="6"/>
        <circle cx="154" cy="74" r="6"/><circle cx="154" cy="46" r="9" fill="currentColor"/>
        <path d="M244 28Q260 24 271 32Q282 24 298 28V68Q282 64 271 72Q260 64 244 68ZM271 32V72"/>
        <path d="M250 38Q258 37 265 40M250 46Q258 45 265 48M250 54Q258 53 265 56M277 40Q285 37 292 38M277 48Q285 45 292 46M277 56Q285 53 292 54"/>
      </g>
    </svg>
    <h1>${esc(t("welcomeTitle"))}</h1>
    <p>${esc(t("welcomeIntro"))}</p>
    <div class="welcome-buttons">${button(t("newProject"),"plus","new-project","primary")}
      ${state.projects.length ? button(t("openProject"),"folder","open-project") : ""}</div>
  </section>`;
}
function openProjectList() {
  dialog(t("openProject"),`<div class="welcome-projects">${[...state.projects].reverse().map(p=>
    `<div class="topic-with-close"><button type="button" data-action="switch-project" data-project="${p.id}">
      <small>#${p.id}</small><span>${esc(p.title)}</span>${icon("right",18)}</button>${deleteButton(p,p.title)}</div>`).join("")}</div>`);
}
function render() {
  if (!state) return;
  document.querySelector("#skip").textContent = t("skip");
  if (!state.project) return renderWelcome();
  renderTop();
  const renderers = {board:renderBoard, library:renderPublications, terms:renderKnowledge, index:renderIndex, knowledge:renderKnowledge};
  content.parentElement.dataset.page = view.page;
  renderers[view.page]();
  renderJob(topics.get(view.project)?.active);
  document.querySelector("#footer").innerHTML = `<div class="foot-inner"><span>${esc(t("reviewTitle"))}</span>
    <a target="_blank" rel="noopener noreferrer" href="https://github.com/kraidiky/grokking-conceptual-review">Grokking Conceptual Review ${icon("external",12)}</a></div>`;
}

function card(p, style) {
  if (style !== "top-card") return `<article class="study-card ${style}" aria-hidden="true" inert><h2 class="visually-hidden">${esc(p.title)}</h2></article>`;
  const expand=iconButton(t("expand"),"external","paper",`data-id="${esc(p.id)}"`);
  const agent=canMakeCards();
  return `<article class="study-card top-card" data-card="${esc(p.id)}">
    ${gallery(p,view.language,expand,external(p.url),canVerify(),state.capabilities?.cardPhotos,agent)}</article>`;
}
const boardQueues = new WeakMap();
function renderBoard() {
  let arena = content.querySelector(".arena");
  const existing = arena?.dataset.project === String(view.project) && arena.lang === view.language;
  if (!existing) {
    historyPinned = false;
    content.innerHTML = `<section class="arena" aria-labelledby="board-heading" data-project="${view.project}" lang="${view.language}">
      <div class="board-toolbar"><h1 id="board-heading" class="visually-hidden">${esc(t("sortTitle"))}</h1><div class="page-actions"></div></div>
      ${buckets.map(b => `<button type="button" class="bucket" data-direction="${b.direction}" data-status="${b.status}" aria-expanded="false" aria-controls="bucket-history" aria-label="${esc(t(b.status))}">
      <span class="bucket-icon">${icon(b.icon,18)}</span><span class="bucket-copy"><strong>${esc(t(b.status))}</strong><small>${esc(t(b.status + "Help"))}</small></span><b class="bucket-count"></b><span class="tray-slot" aria-hidden="true"></span></button>`).join("")}
      <div class="deck"></div>
      <section class="research-motion" aria-hidden="true" aria-label="${esc(t("discover"))}">
        <div class="research-orbit" aria-hidden="true"><i></i><i></i><i></i><span></span></div>
        <div class="research-body">
          <div class="research-head"><h2 aria-live="polite"></h2><span class="research-percent"></span>
          ${iconButton(t("stopSearch"),"cross","cancel-search","hidden")}</div>
          <div class="research-track" role="progressbar" aria-label="${esc(t("discover"))}" aria-valuemin="0" aria-valuemax="100"><span></span></div>
          <p class="research-detail"></p><ol class="research-steps"></ol><p class="research-warning"></p>
        </div>
      </section>
      <section id="bucket-history" class="bucket-history" hidden></section>
      ${jump("library","next")}
      <div class="mobile-decisions" aria-label="${esc(t("decision"))}">${buckets.map(b =>
        button(t(b.status),b.icon,"send","small",`data-status="${b.status}"`)).join("")}</div>
      <div class="sort-footer"><span>${esc(t("included"))} <strong class="included-size"></strong></span>
      <span class="key-hint">${esc(t("selectHint"))} <kbd>Shift</kbd> + ← ↑ ↓ →</span>
      ${iconButton(undoLabel(),"undo","undo")}</div></section>`;
    arena = content.querySelector(".arena");
    bindBuckets();
    bindTouchDecisions();
  }
  const queue = papers().filter(p => p.status === "inbox");
  const known = boardQueues.get(arena);
  const priorIds = known?.ids;
  const ids = new Set(queue.map(p => p.id));
  const signature = JSON.stringify([canVerify(),cardRoute(),state.capabilities?.cardPhotos,queue[0]]);
  const deck = arena.querySelector(".deck");
  if (signature !== known?.signature) {
    const previous=deck.querySelector(".top-card");
    deck.innerHTML = queue.length ?
      [...queue.slice(0,3)].reverse().map((p, index, list) => {
        const html = card(p, ["top-card","behind","backmost"][list.length - 1 - index]);
        return priorIds && !priorIds.has(p.id) ? html.replace("study-card ","study-card arriving ") : html;
      }).join("") :
      `<div class="study-card empty">${icon("check",25)}<h2>${esc(t("emptyTitle"))}</h2><p>${esc(t("emptyText"))}</p>${button(t("addHint"),"plus","add","small")}</div>`;
    if (queue.length) {
      const current=deck.querySelector(".top-card");
      if (previous?.dataset.card===current.dataset.card) current.dataset.slide=previous.dataset.slide;
      bindGallery(current,queue[0],view.language,view.project,api,announce,state.capabilities?.agentCards);
    }
    bindDrag();
  }
  if (!deck.querySelector(".remaining")) deck.insertAdjacentHTML("afterbegin",'<div class="remaining" aria-live="polite"></div>');
  deck.querySelector(".remaining").textContent=tr("Осталось карточек","Cards left")+" · "+queue.length;
  boardQueues.set(arena,{ids,signature});
  const cost = [config().search,cardRoute()].some(route=>route?.provider && route.provider!=="builtin") ? t("searchCost") : "";
  const externalHint = [t("externalSearch"),cost].filter(Boolean).join(" ");
  const controls = button(t("addPapers"),"plus","add","primary",`title="${esc(t("addHint"))}" aria-describedby="search-hint"`) +
    button(t("find"),"search","find","",`title="${esc(t("titleLookup"))}"`) +
    iconButton(t("manualAdd"),"file","manual") +
    `<small id="search-hint">${esc(tr("По теме +5 · Во внешние → поиск 1 похожей","Topic +5 · External → 1 similar paper"))}${cost?`<br>${esc(cost)}`:""}</small>`;
  const toolbar = arena.querySelector(".board-toolbar .page-actions");
  if (toolbar.dataset.markup !== controls) {
    toolbar.innerHTML = controls;
    toolbar.dataset.markup = controls;
    for (const action of arena.querySelectorAll('[data-status="external"]')) {
      action.title = externalHint;
      action.setAttribute("aria-describedby","search-hint");
    }
  }
  for (const bucket of arena.querySelectorAll(".bucket")) {
    bucket.querySelector(".bucket-count").textContent = counts(bucket.dataset.status);
  }
  arena.querySelector(".mobile-decisions").hidden = !queue.length;
  arena.querySelector(".included-size").textContent = counts("include");
  arena.querySelector('[data-action="undo"]').disabled = !state.decisions.length;
}
function bindTouchDecisions() {
  const row = content.querySelector(".mobile-decisions");
  if (!row) return;
  let start;
  row.addEventListener("touchstart", event => {
    const button = event.target.closest("button[data-status]");
    const touch = event.touches[0];
    start = button && event.touches.length === 1 ? {button,x:touch.clientX,y:touch.clientY} : null;
  }, {passive:true});
  row.addEventListener("touchcancel", () => { start = null; });
  row.addEventListener("touchend", event => {
    const touch = event.changedTouches[0];
    if (!start || !touch) return;
    const {button,x,y} = start;
    start = null;
    if (Math.hypot(touch.clientX - x,touch.clientY - y)>14 ||
        !button.contains(document.elementFromPoint(touch.clientX,touch.clientY))) return;
    event.preventDefault();
    actions.send(button);
  }, {passive:false});
}
function dismissHistory() {
  const arena = content.querySelector(".arena");
  if (!arena) return;
  delete arena.dataset.history;
  const panel = content.querySelector("#bucket-history");
  panel.hidden = true;
  content.querySelectorAll(".bucket").forEach(b => b.setAttribute("aria-expanded","false"));
  historyPinned = false;
}
function showHistory(bucket, pinned=false) {
  const arena = content.querySelector(".arena");
  if (!arena) return;
  clearTimeout(historyTimer);
  const {status, direction} = bucket.dataset;
  if (pinned && historyPinned && arena.dataset.history === status) {
    dismissHistory();
    return;
  }
  historyPinned = pinned;
  arena.dataset.history = status;
  content.querySelectorAll(".bucket").forEach(b => b.setAttribute("aria-expanded", String(b === bucket)));
  const panel = content.querySelector("#bucket-history");
  const records = state.decisions.filter(d => d.new_status === status).map(d => d.paper);
  const list = [...new Set([...records, ...papers().filter(p => p.status === status).map(p => p.id)])]
    .map(byId).filter(p => p?.status === status);
  const horizontal = direction === "up" || direction === "down";
  panel.className = "bucket-history " + direction + (horizontal ? " horizontal" : "");
  panel.dataset.status = status;
  panel.hidden = false;
  panel.innerHTML = `<div class="history-head"><strong>${esc(t(status))}</strong><small>${list.length}</small>${iconButton(t("close"),"cross","history-close")}</div>
    <div class="history-scroller">${list.length ? list.map(p => `<button class="history-paper" type="button" data-action="paper" data-id="${esc(p.id)}">${esc(p.title)}</button>`).join("") : `<small>${esc(t("emptyBucket"))}</small>`}</div>
    <div class="history-help">${iconButton(t("prev"),horizontal ? "left" : "up","history-prev")}
    ${button(t("choose"),buckets.find(b => b.status === status).icon,"send","small",`data-status="${status}" ${counts("inbox") ? "" : "disabled"}`)}
    ${iconButton(t("next"),horizontal ? "right" : "down","history-next")}</div>`;
  if (pinned) panel.querySelector(".history-paper")?.focus({preventScroll:true});
}
function bindBuckets() {
  const delayClose = () => {
    clearTimeout(historyTimer);
    historyTimer = setTimeout(() => { if (!historyPinned && !modal.open) dismissHistory(); },190);
  };
  content.querySelectorAll(".bucket").forEach(bucket => {
    bucket.addEventListener("pointerenter", event => {
      if (!drag && !historyPinned && counts(bucket.dataset.status) && event.pointerType !== "touch") showHistory(bucket);
    });
    bucket.addEventListener("pointerleave", delayClose);
    bucket.addEventListener("click", () => { if (!drag) showHistory(bucket, true); });
  });
  const panel = content.querySelector("#bucket-history");
  panel.addEventListener("pointerenter", () => clearTimeout(historyTimer));
  panel.addEventListener("pointerleave", delayClose);
  panel.addEventListener("wheel", event => {
    const scroller = panel.querySelector(".history-scroller");
    if (panel.classList.contains("horizontal") && scroller.scrollWidth > scroller.clientWidth && event.deltaY) {
      event.preventDefault();
      scroller.scrollLeft += event.deltaY;
    }
  }, {passive:false});
}
function bindDrag() {
  const card = content.querySelector(".top-card");
  if (!card) return;
  const targets = new Map([...content.querySelectorAll(".bucket")].map(b => [b.dataset.direction,b]));
  const targetAt = (dx,dy) => {
    const x = dx / (innerWidth < 600 ? 46 : 105), y = dy / 73;
    if (Math.max(Math.abs(x),Math.abs(y)) <= 1) return null;
    const direction = Math.abs(x) > Math.abs(y) ? (x < 0 ? "left" : "right") : (y < 0 ? "up" : "down");
    return targets.get(direction);
  };
  card.addEventListener("pointerdown", event => {
    if (drag || view.loading || event.button !== 0 || event.target.closest("button,a,.story-body") ||
        event.target.closest(".photo")) return;
    dismissHistory();
    drag = {x:event.clientX, y:event.clientY, id:event.pointerId, target:null, frame:0};
    card.setPointerCapture(event.pointerId);
    card.classList.add("dragging");
  });
  card.addEventListener("pointermove", event => {
    const gesture = drag;
    if (gesture?.id !== event.pointerId) return;
    gesture.dx = event.clientX - gesture.x;
    gesture.dy = event.clientY - gesture.y;
    if (gesture.frame) return;
    gesture.frame = requestAnimationFrame(() => {
      gesture.frame = 0;
      if (drag !== gesture) return;
      const {dx,dy} = gesture;
      const target = targetAt(dx,dy);
      if (target !== gesture.target) {
        gesture.target?.classList.remove("active");
        target?.classList.add("active");
        gesture.target = target;
      }
      card.style.transform = "translate3d(" + dx + "px," + dy + "px,0) rotate(" +
        Math.min(11,Math.max(-11,dx * .032)) + "deg)";
    });
  });
  for (const kind of ["pointerup","pointercancel","lostpointercapture"]) card.addEventListener(kind, event => {
    if (drag?.id !== event.pointerId) return;
    const gesture = drag;
    const target = kind === "pointerup" ? targetAt(event.clientX - gesture.x,event.clientY - gesture.y) : null;
    drag = null;
    cancelAnimationFrame(gesture.frame);
    gesture.target?.classList.remove("active");
    card.style.transform = "";
    card.classList.remove("dragging");
    if (target) decide(card.dataset.card, target.dataset.status);
  });
}
async function decide(id, status, note) {
  const paper = byId(id), project = view.project;
  if (!paper || view.loading) return;
  view.loading = true;
  try {
    const saved = await api("decision", {paper:id, status, note:note ?? paper.note ?? "",
      findSimilar:status==="external" && paper.status!=="external"});
    if (saved.searchJob) {
      const topic = topicJobs(project);
      topic.seen ??= saved.searchJob - 1;
      jobTopics.add(project);
      void pollTopic(project);
    }
    if (view.project !== project) return;
    if (modal.open) modal.close();
    await load();
    cue(status==="include"?660:status==="exclude"?330:440);
    const active = topicJobs(project).active;
    const queued = saved.searchPending || (saved.searchJob && active && active.id!==saved.searchJob);
    const feedback = queued ? t("similarQueued") : saved.searchJob ? t("lookingSimilar") : "";
    announceSaved(saved, [t(status === paper.status ? "done" : status),feedback].filter(Boolean).join(" · "));
  } catch (error) { announce(error.message); }
  finally { if (view.project === project) view.loading = false; }
}

let displayedLinks = [];
let graphData={nodes:[],edges:[]};
let bibliography;
function loadBibliography() {
  const project=view.project;
  const key=JSON.stringify([project,state.project.revision,papers().filter(p=>p.status==="include").map(p=>p.id)]);
  if (bibliography?.key!==key) {
    const request=bibliography={key,project};
    graphData=citationGraph(papers(),state.links);
    if (!graphData.nodes.length) return;
    request.pending=true;
    api("publications",null,{project}).then(data=>{
      if (request===bibliography) request.data=data;
    }).catch(()=>{ request.data={}; }).finally(()=>{
      request.pending=false;
      if (bibliography!==request || view.project!==project || view.page!=="library" || !state?.project) return;
      graphData=citationGraph(papers(),state.links,request.data);
      renderPublicationStage();
    });
  } else graphData=citationGraph(papers(),state.links,bibliography.data);
}
function graphCount(p) {
  return [p.citationCount!==null ? `Semantic Scholar · ${t("citationCount")} ${p.citationCount}` : "",
    `${t("citationCorpus")} ${p.internal}`].filter(Boolean).join(" · ");
}
function publicationNodes() {
  const q = view.paperQuery.trim().toLocaleLowerCase(view.language);
  return graphData.nodes.filter(p =>
    (!q || [p.title, p.year, description(p), ...(p.authors || [])].some(v => String(v ?? "").toLocaleLowerCase(view.language).includes(q))))
    .map(p => {
      const first = p.authors?.[0]?.trim() || "";
      const author = first.includes(",") ? first.split(",")[0] : first.split(/\s+/).at(-1);
      return {...p,label:author || bound(p.title,11)};
    });
}
function graphSidebarPaper(p) {
  if (!p) return `<p>${esc(t("clickGraph"))}</p>`;
  p=graphData.nodes.find(node=>node.id===p.id)||p;
  const adjacent = displayedLinks.filter(e => [e.source,e.target].includes(p.id));
  const neighbors = new Set(adjacent.map(e=>e.source===p.id ? e.target : e.source));
  const connections = adjacent.map(e => {
    const id=e.source===p.id?e.target:e.source;
    const relation=e.kind==="related"?t("graphRelated"):e.source===p.id?t("graphCites"):tr("Цитируется в","Cited by");
    return `<button type="button" data-action="paper-node" data-id="${esc(id)}"><small>${esc(relation)} · ${esc(e.origin||"")}</small>${esc(byId(id)?.title)}</button>`;
  });
  return `<h3>${esc(p.title)}</h3><span data-status="${esc(p.status)}" class="eyebrow">${esc(t("included"))}</span>
    <p>${esc([(p.authors ?? []).join(", "),p.year].filter(Boolean).join(" · "))}</p>
    <p class="citation-count">${esc(graphCount(p))}</p>
    <p>${esc(description(p))}</p><div class="graph-side-actions">${external(p.url,t("source"),"btn small")}
    ${button(t("expand"),"file","paper","small",`data-id="${esc(p.id)}"`)}${button(t("related"),"search","related","small",`data-id="${esc(p.id)}"`)}</div>
    <strong>${esc(t("graphNeighbors"))} · ${neighbors.size}</strong>
    <div class="graph-list connections">${connections.join("") || esc(tr("Среди показанных статей связи не найдены.","No links found among displayed papers."))}</div>`;
}
function activeNode(id, edges) {
  const connected = new Set(edges.filter(e => e.source === id || e.target === id).flatMap(e => [e.source,e.target]));
  if (id) connected.add(id);
  content.querySelectorAll(".graph-line").forEach(line=>{
    const adjacent = line.dataset.from===id || line.dataset.to===id;
    line.classList.toggle("adjacent",adjacent);
    line.classList.toggle("subdued",connected.size>1 && !adjacent);
  });
  content.querySelectorAll("[data-node]").forEach(node => {
    const selected = node.dataset.node === id;
    node.classList.toggle("selected",selected);
    node.classList.toggle("subdued", Boolean(id) && !connected.has(node.dataset.node));
    node.setAttribute("aria-pressed",String(selected));
  });
}
function selectPaper(id) {
  const p = byId(id);
  if (!p) return;
  view.selectedPaper = id;
  if (content.querySelector(`.graph-node[data-node="${CSS.escape(id)}"]`)) activeNode(id,displayedLinks);
  else renderPublicationDiagram(publicationNodes());
  content.querySelector("#paper-inspector").innerHTML = graphSidebarPaper(p);
  content.querySelector(".graph-side").scrollTop=0;
}
function renderPublicationDiagram(nodes) {
  const stage = content.querySelector(".graph-stage");
  const shown = nodes.slice(0,GRAPH_NODE_LIMIT);
  if (shown.length < nodes.length && !shown.some(p => p.id === view.selectedPaper)) {
    const selected = nodes.find(p => p.id === view.selectedPaper);
    if (selected) shown[shown.length - 1] = selected;
  }
  const edges = publicationLinks(shown,graphData.edges,view.language);
  displayedLinks = edges;
  const key = JSON.stringify([graphData.global,shown[0]?.sizeMax,shown.map(({id,title,label,status,year,sizeCount}) => [id,title,label,status,year,sizeCount]), edges]);
  if (graphKeys.get(stage) !== key) {
    if (graphKeys.has(stage)) Object.assign(view.camera.library,{x:0,y:0,zoom:1});
    graphKeys.set(stage,key);
    stage.innerHTML = shown.length ? drawGraph(shown,edges,"papers",{...translations[view.language],graphSize:t(graphData.global?"graphSize":"graphSizeLocal"),sizeCaption:t(graphData.global?"citationCount":"citationCorpus")},null,stage.clientWidth<590) :
      `<div class="graph-empty">${esc(counts("include") ? t("noPapers") : tr("Включите статьи в основной корпус на этапе отбора.","Include papers during triage to create the graph."))}</div>`;
    bindGraph(stage,selectPaper,view.camera.library);
  }
  const count = content.querySelector("#paper-graph-count");
  count.hidden = shown.length === nodes.length;
  const label = `${t("graphDisplayed")} ${shown.length} / ${nodes.length}`;
  if (count.textContent !== label) count.textContent = label;
  activeNode(view.selectedPaper,edges);
}
function renderPublicationStage() {
  const info=content.querySelector("#bibliography-state");
  if (info) {
    info.hidden=graphData.global || !graphData.nodes.length;
    info.textContent=bibliography?.pending?tr("Проверяем списки литературы…","Checking references…"):
      tr("Данные каталога неполны. Размер отражает цитирования в корпусе.","Catalog counts are incomplete. Sizes reflect citations in the corpus.");
  }
  const nodes = publicationNodes();
  if (!nodes.some(p => p.id === view.selectedPaper)) view.selectedPaper = nodes[0]?.id ?? null;
  renderPublicationDiagram(nodes);
  content.querySelector("#paper-inspector").innerHTML = graphSidebarPaper(byId(view.selectedPaper));
  const list = content.querySelector("#paper-list");
  const markup = nodes.map(p => `<button type="button" data-action="paper-node" data-id="${esc(p.id)}">${esc(p.title)}</button>`).join("");
  if (paperListMarkup.get(list) !== markup) {
    paperListMarkup.set(list,markup);
    list.innerHTML = markup;
  }
}
function needsReview() {
  return counts("include") && (!state.review || state.review.stale || (state.review.origin==="model" && !state.review.coverage?.fullTexts)) && canVerify();
}
const graphHelp = () => iconButton(t("graphHelp"),"help","graph-help");
function explainGraphs() {
  const sections = [
    [t("paperGraph"),tr(
      "Каждый круг — включённая статья. Внутри указаны первый автор и год, при отсутствии автора — начало названия. Чем больше цитирований у статьи, тем крупнее круг. Зелёным выделены самые цитируемые работы. Если Semantic Scholar вернул числа не для всех статей, учитываем только цитирующие работы из основного корпуса. Тематические связи и исходящие ссылки на размер не влияют. Стрелка ведёт к цитируемой статье, пунктир соединяет работы на близкие темы.",
      "Each circle represents an included paper. Its label shows the first author and year, or a short title if the author is missing. Larger circles mean more citations. Green highlights highly cited papers. If Semantic Scholar counts are incomplete, all sizes use the number of citing papers in the included corpus. Topic links and outgoing references do not count. Arrows point to cited papers. Dashes connect related topics.")],
    [t("reviewTitle"),tr(
      "Обзор объясняет понятия на языке проекта. В индексе они собраны по категориям. Откройте понятие, чтобы прочитать определение, увидеть варианты названия и проверить цитаты в источниках.",
      "The review explains concepts in the project language. The index groups them by category. Open a concept for its definition, alternative names and source quotations.")],
    [t("knowledge")+" · "+t("reviewedLinks"),tr(
      "В этом слое собраны связи графа знаний. Стрелка показывает направление отношения. Выберите понятие и откройте связь в панели справа, чтобы проверить, что именно утверждают авторы.",
      "This layer shows the knowledge graph. An arrow shows the direction of a relationship. Select a concept and inspect its links in the side panel to check what the authors say.")],
    [t("knowledge")+" · "+t("mentionLinks"),tr(
      "Этот слой заменяет отдельный граф терминов. Пунктир означает, что выражения встречаются в названии или аннотации одной статьи. Совместное упоминание само по себе не подтверждает, что одно влияет на другое.",
      "This layer replaces the separate term graph. Dashed lines link expressions in the title or abstract of the same paper. Co-occurrence alone cannot establish that one affects the other.")],
  ];
  dialog(t("graphHelp"),`<div class="graph-guide">${sections.map(([name,text])=>`<section><h3>${esc(name)}</h3><p>${esc(text)}</p></section>`).join("")}</div>`);
}
function renderPublications() {
  loadBibliography();
  const shell = content.querySelector(".graph-shell");
  if (shell?.dataset.project === String(view.project) && shell.lang === view.language) {
    renderPublicationStage();
    return;
  }
  content.innerHTML = `${sectionHead(t("paperGraph"),t("publicationsDesc") + (needsReview()?tr(". Стрелка справа запустит сборку обзора с выбранной моделью.",". The right arrow starts the review using your selected model."):""),graphHelp()+button(t("find"),"search","find","primary"),title())}
  <section class="panel graph-shell" data-project="${view.project}" lang="${view.language}"><div class="graph-stage"></div><aside class="graph-side">
    <input id="paper-query" type="search" aria-label="${esc(t("publicationSearch"))}" placeholder="${esc(t("publicationSearch"))}" value="${esc(view.paperQuery)}">
    <p id="bibliography-state" role="status" hidden></p>
    <p id="paper-graph-count" role="status" hidden></p>
    <section id="paper-inspector" class="paper-detail" aria-live="polite"></section><div id="paper-list" class="graph-list"></div></aside></section>${jump("board","prev")}${jump("index","next",needsReview()?t("build"):t("index"))}`;
  const query = content.querySelector("#paper-query");
  let filterTimer;
  query.addEventListener("input", () => {
    view.paperQuery = query.value;
    clearTimeout(filterTimer);
    filterTimer = setTimeout(() => { if (query.isConnected) renderPublicationStage(); },140);
  });
  renderPublicationStage();
}

function evidenceCard(e) {
  const p = byId(e.paper);
  const label = e.n ? "[" + e.n + "] " : "";
  const status = e.status === "curated" ? "curatedStatus" : e.status;
  return `<div class="source-card">${external(e.url,label + (p?.title || e.title || t("source")))}
    <small>${esc(t(e.kind))}${e.kind===e.block?"":" · "+esc(e.block)}${status ? " · " + esc(t(status)) : ""}</small>
    ${e.quote ? `<blockquote>${esc(e.quote)}</blockquote>` : ""}<p>${esc(e.claim)}</p>
    ${e.quote && e.kind !== "annotated" ? button(t("viewSource"),"file","saved-source","small",`data-id="${esc(e.paper)}" data-block="${esc(e.block)}" data-version="${esc(e.sourceVersion || "")}"`) : ""}
    ${e.limits ? `<small>${esc(t("limitations"))} · ${esc(e.limits)}</small>` : ""}
    ${e.reason && ["uncertain","rejected"].includes(e.status) ? `<small>${esc(e.reason)}</small>` : ""}</div>`;
}
function typePath(id, types) {
  const path = [];
  while (id && path.length < types.size) {
    const type = types.get(id);
    if (!type) break;
    path.unshift(type.label);
    id = type.parent;
  }
  return path.join(" › ");
}
function conceptType(concept) {
  const types = new Map((state.review?.ontology?.types || []).map(type => [type.id,type]));
  const path = typePath(concept.classId,types);
  return path ? `<p><small>${esc(t("ontologyClass"))} · ${esc(path)}</small></p>` : "";
}
function conceptText(term, heading) {
  const copy = term.definition ? tr("Скопировать понятие и определение","Copy term and definition") : tr("Скопировать термин","Copy term");
  return `<section class="term-text"><${heading}>${esc(term.title)}</${heading}>
    ${term.definition ? `<p>${esc(term.definition)}</p>` : ""}
    ${term.detail ? `<h4>${tr("Как это работает","How it works")}</h4><p>${esc(term.detail)}</p>` : ""}
    ${term.nuance ? `<h4>${tr("Нюансы и границы применимости","Distinctions and limits")}</h4><p>${esc(term.nuance)}</p>` : ""}</section>
    ${button(copy,"copy","copy-term","small")}`;
}

async function copyTerm(control) {
  const block = control.previousElementSibling;
  // pywebview 6.2.1 passes an invalid permission enum to PyQt6 on clipboard requests.
  if (window.pywebview?.platform !== "qtwebengine" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(block.innerText);
      return announce(tr("Скопировано","Copied"));
    } catch { /* Try copying the selection instead. */ }
  }
  const range = document.createRange();
  range.selectNodeContents(block);
  const selection = window.getSelection();
  selection.removeAllRanges();
  selection.addRange(range);
  let copied = false;
  try { copied = document.execCommand?.("copy"); } catch { /* Leave the selection ready for manual copy. */ }
  if (!copied) return announce(tr("Текст выделен. Нажмите Ctrl+C.","Text selected. Press Ctrl+C."));
  selection.removeAllRanges();
  announce(tr("Скопировано","Copied"));
}

function conceptBody(c) {
  return `${conceptText(c,"h2")}
    ${conceptType(c)}
    ${c.aliases?.length ? `<h3>${esc(t("aliases"))}</h3><p>${esc(c.aliases.join(" · "))}</p>` : ""}
    <h3>${esc(t("evidence"))}</h3>${c.evidence.filter(e => kept(byId(e.paper))).map(evidenceCard).join("")}`;
}
function paperCount(count) {
  const ru = {one:"статья",few:"статьи",many:"статей",other:"статей"};
  return count+" "+tr(ru[new Intl.PluralRules("ru").select(count)],count===1?"paper":"papers");
}
function conceptIndex(nodes,onMap) {
  const types = new Map((state.review?.ontology?.types || []).map(type=>[type.id,type]));
  const sections = new Map();
  const action = onMap ? "focus-concept" : "open-concept";
  for (const concept of nodes) {
    const group = concept.definition ? typePath(concept.classId,types) || t("concepts") : t("terms");
    if (!sections.has(group)) sections.set(group,[]);
    const citations = concept.evidence?.filter(e=>kept(byId(e.paper))) || concept.sources;
    const count = new Set(citations.map(e=>e.paper)).size;
    sections.get(group).push({concept,count});
  }
  return `<section class="concept-index${onMap?" panel":""}" tabindex="-1">
    <h2>${esc(t("conceptIndex"))}<small>${nodes.length}</small></h2>
    ${[...sections].map(([category,entries],i)=>`<section class="index-group"><h3>${i+1}. ${esc(category)}</h3>
      ${entries.sort((a,b)=>b.count-a.count || a.concept.title.localeCompare(b.concept.title,view.language)).map(({concept:c,count})=>
        `<div class="index-entry"><button type="button" data-action="${action}" data-id="${esc(c.id)}">
          <span>${esc(c.title)}${c.aliases?.length?` <small>(${esc(c.aliases.join(", "))})</small>`:""}</span>
          <small>${esc(paperCount(count))}${icon(onMap?"up":"right",15)}</small></button>
          ${c.definition?`<p>${esc(c.definition)}</p>`:""}</div>`).join("")}</section>`).join("")}</section>`;
}
function termEvidence(review) {
  if (!review?.termIndex || review.stale) return new Map();
  const rows = [...review.concepts.flatMap(c=>c.evidence),...(review.supporting||[])];
  const evidence = new Map(rows.filter(e=>kept(byId(e.paper))).map(e=>[e.id,e]));
  return new Map(Object.entries(review.termIndex).map(([term,ids])=>
    [term,ids.map(id=>evidence.get(id)).filter(Boolean)]).filter(([,refs])=>refs.length));
}
async function openVerifiedTerms(control) {
  const project=view.project;
  const pending=control.dataset.action==="verified-terms";
  const review=pending?await api("verified-terms",null,{project}):state.review;
  if (project!==view.project || (pending && review.language!==view.language)) return;
  const terms=termEvidence(review);
  const names=[...terms.keys()].sort((a,b)=>terms.get(b).length-terms.get(a).length || a.localeCompare(b,view.language));
  const help=pending?tr("Здесь собраны термины из проверенных утверждений. Определения и связи ещё не готовы.","These terms come from verified claims. Definitions and relationships are still pending."):t("evidenceTermsHelp");
  const search=tr("Поиск по терминам","Search terms");
  dialog(t("evidenceTerms"),`<p>${esc(help)}</p>
    <input type="search" aria-label="${search}" placeholder="${search}" autofocus>
    <div class="term-list"></div><button type="button" class="btn small" hidden></button>`);
  const input=modal.querySelector("input");
  const list=modal.querySelector(".term-list");
  const more=list.nextElementSibling;
  function filter() {
    const query=input.value.trim().toLocaleLowerCase(view.language);
    const matches=names.filter(name=>name.toLocaleLowerCase(view.language).includes(query));
    list.textContent=matches.length?"":t("noResults");
    function next() {
      const start=list.childElementCount;
      for (const name of matches.slice(start,start+60)) {
        const row=document.createElement("details"), refs=terms.get(name);
        row.innerHTML=`<summary>${esc(name)} · ${refs.length} · ${esc(paperCount(new Set(refs.map(e=>e.paper)).size))}</summary>`;
        row.ontoggle=()=>{
          if (row.open && row.children.length===1) row.insertAdjacentHTML("beforeend",refs.map(evidenceCard).join(""));
        };
        list.append(row);
      }
      more.hidden=list.childElementCount>=matches.length;
      more.textContent=`${tr("Показать ещё","Show more")} · ${list.childElementCount} / ${matches.length}`;
    }
    more.onclick=next;
    next();
  }
  input.oninput=filter;
  filter();
}
function fullTextCoverage(review) {
  const coverage = !review?.stale && review?.coverage;
  const n = coverage?.fullTexts || 0;
  const missing = (topicJobs(view.project).missing || (n ? review.omitted : []) || [])
    .map(byId).filter(p=>p?.status==="include");
  if (!n && !missing.length) {
    if (!review?.stale && review?.origin==="model" && !coverage?.fullTexts) {
      return `<p class="state-note">${tr("Этот обзор создан по прежней методике. Соберите его заново, чтобы проанализировать полные тексты.","This review used the previous method. Rebuild to analyze the full texts.")}</p>`;
    }
    return "";
  }
  const summary = n && !topicJobs(view.project).missing ?
    tr(`Прочитано полных текстов ${n} из ${n+missing.length} · Фрагментов ${coverage.blocks} · Подтверждено утверждений ${coverage.supported} из ${coverage.extracted}`,
       `Full texts read ${n} of ${n+missing.length} · Passages ${coverage.blocks} · Claims verified ${coverage.supported} of ${coverage.extracted}`) : tr("Не удалось получить полные тексты.","Could not retrieve the full texts.");
  return `<section class="state-note full-text-coverage" role="status">${esc(summary)}
    ${missing.length?`<details ${n?"":"open"}><summary>${esc(t("partialText"))} · ${missing.length}</summary>
      <p>${tr("Добавьте недостающие тексты и снова соберите обзор. Аннотации и выдержки не используются.","Add the missing texts and build again. Abstracts and excerpts are excluded.")}</p>
      ${missing.map(p=>`<button type="button" class="btn small" data-action="paste" data-full="1" data-id="${esc(p.id)}">${icon("plus",14)}${esc(p.title)}</button>`).join("")}</details>`:""}</section>`;
}
function renderIndex() {
  const review = state.review;
  const concepts = activeConcepts();
  const concept = conceptById(view.concept);
  const exportControl = state.capabilities?.exportPicker ? button(t("saveExport"),"download","save-export") :
    `<a class="btn" href="/api/export?project=${view.project}" download="index.md">${icon("download",16)}${esc(t("export"))}</a>`;
  const mapUrl = concepts.length ? pageHash("knowledge",concept?.id) : "#terms";
  const controls = graphHelp()+`<a class="btn" href="${mapUrl}">${icon("graph",16)}${esc(t("showGraph"))}</a>` +
    exportControl + button(t("build"),"spark","build","primary");
  const coverage = fullTextCoverage(review);
  const waiting=state.verifiedTerms && !review;
  const titleText=waiting?tr("Проверенные цитаты уже доступны","Verified quotations are ready"):t("emptyReview");
  const help=waiting?tr("Откройте список терминов выше. Чтобы закончить определения и связи, продолжите сборку обзора.","Open the terms above. Resume the review to finish definitions and relationships."):t("emptyReviewHelp");
  let body = `<div class="review-empty"><h2>${esc(titleText)}</h2>${coverage?"":`<p>${esc(help)}</p>`}</div>`;
  if (review && !concept) {
    const count=!review.stale && Object.keys(review.termIndex || {}).length;
    body = `<span class="eyebrow">${esc(t(review.origin === "curated" ? "curated" : "modelReview"))}</span><h2>${esc(review.title)}</h2>
      <p>${esc(review.intro)}</p>${concepts.length ? conceptIndex(concepts,false) : ""}
      ${count?button(`${t("evidenceTerms")} · ${count}`,"search","review-terms","review-support"):""}
      ${!review.stale && review.supporting?.some(e => kept(byId(e.paper))) ?
        `<details class="review-support"><summary>${esc(t("reviewSupport"))} · ${review.supporting.length}</summary>
          <p>${esc(t("reviewSupportHelp"))}</p>${review.supporting.filter(e => kept(byId(e.paper))).map(e =>
          `${e.terms?.length ? `<strong>${esc(e.terms.join(" · "))}</strong>` : ""}${evidenceCard(e)}`).join("")}</details>` : ""}
      ${review.notes?.some(e => kept(byId(e.paper))) ? `<details><summary>${esc(t("reviewNotes"))}</summary>${review.notes.filter(e => kept(byId(e.paper))).map(evidenceCard).join("")}</details>` : ""}`;
  }
  if (concept) body = conceptBody(concept);
  content.innerHTML = `${sectionHead(t("reviewTitle"),t("reviewDescription"),controls,title())}
  ${reviewNotice(review)}
  ${coverage}
  <section class="panel review-busy" hidden role="status" aria-live="polite">
    <div class="research-orbit" aria-hidden="true"><i></i><i></i><i></i><span>${icon("spark",18)}</span></div>
    <div><h2></h2><p></p><progress></progress><ol class="research-steps"></ol></div>
  </section>
  <div class="index-preview" hidden>${button(t("evidenceTerms"),"search","verified-terms","small")}</div>
  ${searchPanel()}
  <section class="panel index-layout"><aside class="index-nav"><h2>${esc(t("contents"))}</h2>
    <button type="button" data-action="open-concept" aria-current="${!concept}">${esc(t("overview"))}</button>${concepts.map(c =>
    `<button type="button" data-action="open-concept" data-id="${esc(c.id)}" aria-current="${c.id === concept?.id}">${esc(c.title)}</button>`).join("")}</aside>
  <article class="index-main">${body}</article></section>${jump("library","prev")}`;
  bindSearch();
}

function reviewNotice(review) {
  const notice = review?.stale ? "stale" :
    review?.origin === "model" && !review.edges?.some(edge => edge.predicate) ? "noTypedRelations" : "";
  return notice ? `<p class="state-note" role="status">${esc(t(notice))}</p>` : "";
}

function knowledgeEdges(concepts) {
  const known = new Set(concepts.map(concept => concept.id));
  const claims = new Set(concepts.flatMap(concept => concept.evidence.filter(e => kept(byId(e.paper))).map(e => e.id)));
  return (state.review?.edges || []).filter(edge => known.has(edge.source) && known.has(edge.target)
    && (!edge.claims?.length || edge.claims.some(id => claims.has(id))));
}
function drawTermMap(nodes, edges, kind, id, select) {
  const stage = content.querySelector(".graph-stage");
  const overview = stage.querySelector(".all-links")?.checked || !edges.length;
  const shown = overview ? edges : edges.filter(e=>e.source===id || e.target===id);
  const related = new Set([id,...shown.flatMap(e=>[e.source,e.target])]);
  const visible = overview ? nodes : nodes.filter(n=>related.has(n.id));
  const camera = view.camera[view.page];
  const focus = document.activeElement;
  const nodeFocused = focus?.matches(".graph-node"), switchFocused = focus?.matches(".all-links");
  const reset = switchFocused || (!overview && stage.dataset.focus!==id);
  if (reset) Object.assign(camera,{x:0,y:0,zoom:1});
  stage.dataset.focus=id;
  stage.innerHTML = drawGraph(visible,shown,kind,translations[view.language],overview ? null : id,stage.clientWidth<590) +
    (edges.length ? `<label class="graph-mode"><input type="checkbox" class="all-links" ${overview?"checked":""}>
      ${esc(t("allRelations"))} · ${shown.length}/${edges.length}</label>` : "");
  stage.querySelector(".all-links")?.addEventListener("change",()=>select(id));
  bindGraph(stage,select,camera);
  activeNode(id,shown);
  if (!switchFocused) content.querySelector(".graph-side").scrollTop=0;
  if (nodeFocused) stage.querySelector(".graph-node.selected")?.focus({preventScroll:true});
  if (switchFocused) stage.querySelector(".all-links")?.focus({preventScroll:true});
}

function conceptInspector(term,edges) {
  const id = term.id;
  const relations = edges.filter(e => e.source === id || e.target === id).flatMap(e => {
    const other = conceptById(e.source === id ? e.target : e.source);
    if (!other) return [];
    const control = button((e.source === id ? "→ " : "← ") + other.title + " · " + e.label,"","term-node","small",`data-id="${esc(other.id)}"`);
    const sources = [...new Map([...term.evidence,...other.evidence].filter(source =>
      e.claims?.includes(source.id) && kept(byId(source.paper))).map(source => [source.id,source])).values()];
    return [sources.length ? `<details><summary>${esc(e.label)} · ${esc(other.title)}</summary>
      ${control}${sources.map(evidenceCard).join("")}</details>` : control];
  });
  return `${conceptText(term,"h3")}
    ${conceptType(term)}
    ${button(t("browseIndex"),"file","open-concept","small",`data-id="${esc(id)}"`)}
    ${relations.length ? `<div class="graph-side-actions concept-relations">${relations.join("")}</div>` : ""}
    <h3>${esc(t("evidence"))}</h3>
    ${term.evidence.filter(e => kept(byId(e.paper))).map(evidenceCard).join("")}`;
}
function selectConcept(id) {
  const choice = content.querySelector(".concept-choice");
  if (choice && [...choice.options].some(option=>option.value===id)) {
    choice.value = id;
    choice.dispatchEvent(new Event("change"));
  } else {
    view.selectedTerm = id;
    view.mapLayer = null;
    renderKnowledge();
  }
}
function renderSearchResults() {
  const output = content.querySelector("#search-results");
  if (!output) return;
  const result = view.searchResult;
  const answer = view.answer;
  if (!result && !answer) {
    output.replaceChildren();
    return;
  }
  const matches = result?.matches || [];
  const heading = result?.method === "lexical+graph" ? t("graphLexical") : result?.method;
  output.innerHTML = `${answer ? `<h3>${esc(t("answer"))}</h3><p>${esc(answer.answer || (t("noAnswer") + " · " + tr("Фрагментов найдено","Passages retrieved") + " " + (answer.retrieved ?? 0)))}</p>
    ${answer.citations?.length ? `<h3>${esc(t("graphSources"))}</h3>${answer.citations.map(evidenceCard).join("")}` : ""}` : ""}
    ${result ? `<p><small>${esc(heading)}${result.warning ? " · " + esc(t("embedderWarning")) : ""}</small></p>
    ${matches.length ? `<div class="result-list">${matches.map(m => `<button type="button" data-action="${({concept:"term-node",paper:"paper",source:"saved-source"})[m.type]}" data-id="${esc(m.id)}"
      data-block="${esc(m.block)}" data-version="${esc(m.sourceVersion)}">
      <span><strong>${esc(m.title)}</strong><small>${esc(bound(m.text,205))}${m.via ? " · " + esc(t("graphVia")) : ""}</small></span>${icon("right",16)}</button>`).join("")}</div>` : `<p>${esc(t("noResults"))}</p>`}` : ""}`;
}
function searchPanel() {
  return `<section class="panel search-panel"><form class="search-form" id="graph-search">
    <input type="search" id="knowledge-query" required maxlength="400" value="${esc(view.searchQuery)}" aria-label="${esc(t("searchGraph"))}" placeholder="${esc(t("searchGraph"))}">
    <button type="submit" class="btn primary">${icon("search",16)}${esc(t("submitSearch"))}</button>
    ${button(t("useAi"),"spark","answer","",canVerify() ? "" : `disabled title="${esc(t("emptyReviewHelp"))}"`)}</form>
    <div id="search-results" aria-live="polite"></div></section>`;
}
function bindSearch() {
  renderSearchResults();
  content.querySelector("#graph-search").addEventListener("submit", event => {
    event.preventDefault();
    runSearch();
  });
}
function mentionInspector(term) {
  const sources = [...term.sources].sort((a,b)=>b.priority-a.priority);
  return `<div id="selection-term-inspector">${term.definition?"":conceptText(term,"h3")}
    <h3>${esc(t("termSources"))} · ${sources.length}</h3>${sources.map(source=>`<div class="source-card">
    ${button(byId(source.paper).title,"","paper","small term-source",`data-id="${esc(source.paper)}"`)}
    <small>${esc(t(source.kind==="title" ? "termTitleSource" : "abstract"))}</small>
    ${source.kind==="abstract"?`<blockquote>${esc(source.quote)}</blockquote>`:""}</div>`).join("")}</div>`;
}
function renderKnowledge() {
  const concepts = activeConcepts();
  const relations = knowledgeEdges(concepts);
  const terms = selectionTermGraph(papers(),view.language);
  const layer = !concepts.length ? "mentions" : !terms.nodes.length ? "review" :
    view.mapLayer || (state.review?.coverage?.fullTexts ? "review" : "all");
  const {nodes,edges,ids} = conceptMap(concepts,relations,terms,layer);
  const byTerm = new Map(nodes.map(node=>[node.id,node]));
  const shown = edges.map(e=>e.kind==="related" ? {...e,label:`${t("termCooccurrence")} · ${paperCount(e.count)}`} : e);
  const controls = graphHelp()+`<a class="btn back-to-review" href="#index">${icon("up",16)}${esc(t("toReview"))}</a>`;
  const heading = sectionHead(t("knowledge"),t("knowledgeDesc"),controls,title());
  if (!nodes.length) {
    content.innerHTML = heading+`<p class="state-note">${esc(t(counts("include")?"noTermMetadata":"noIncludedTerms"))}</p>`;
    return;
  }
  const filters = [
    ["all",tr("Вместе","Together")],["review",t("reviewedLinks")],["mentions",t("mentionLinks")],
  ];
  const layerInputs = filters.map(([id,text])=>`<button type="button" class="map-filter" data-layer="${id}" aria-pressed="${id===layer}">
    ${id==="all" ? icon("layers",16) : `<i class="map-key ${id}" aria-hidden="true"></i>`}${esc(text)}</button>`).join("");
  const choiceLabel = layer==="mentions" ? t("termChoice") : tr("Выбрать понятие","Choose a concept");
  content.innerHTML = `${heading}${reviewNotice(state.review)}
    ${searchPanel()}${ontologyPanel()}
    <div class="map-toolbar">
      ${concepts.length && terms.nodes.length ? `<div class="map-filters" role="group" aria-label="${tr("Связи на карте","Map layers")}">${layerInputs}</div>` :
        `<span class="map-layer-label"><i class="map-key ${layer}"></i>${esc(layer==="review"?t("reviewedLinks"):t("mentionLinks"))}</span>`}
      <button type="button" class="btn small map-index-link">${esc(t("conceptIndex"))} · ${nodes.length}${icon("down",15)}</button>
    </div>
    <section class="panel graph-shell map-shell"><div class="graph-stage"></div>
      <aside class="graph-side"><label class="form-label">${esc(choiceLabel)}
        <select class="concept-choice" id="${layer==="mentions"?"selection-term-choice":"concept-choice"}">${nodes.map(term=>
          `<option value="${esc(term.id)}">${esc(term.title)}${term.sources.length && (!term.definition || layer==="mentions")?" ("+term.sources.length+")":""}</option>`).join("")}</select></label>
        <div id="concept-inspector"></div>
      </aside></section>${conceptIndex(nodes,true)}`;
  bindSearch();
  const choice = content.querySelector(".concept-choice");
  function inspect(id) {
    const term = byTerm.get(id);
    if (!term) return;
    view.selectedTerm = id;
    if (term.termId) view.selectedDraftTerm = term.termId;
    choice.value = id;
    const inspector = content.querySelector("#concept-inspector");
    inspector.innerHTML = (term.definition ? conceptInspector(term,relations) : "") +
      (term.sources.length && layer!=="review" ? mentionInspector(term) : "");
    drawTermMap(nodes,shown,"concepts",id,inspect);
    content.querySelectorAll(".index-entry button").forEach(control=>control.setAttribute("aria-current",String(control.dataset.id===id)));
  }
  choice.addEventListener("change",()=>inspect(choice.value));
  content.querySelectorAll(".map-filter").forEach(control=>control.addEventListener("click",()=>{
    if (view.mapLayer===control.dataset.layer) return;
    view.mapLayer = control.dataset.layer;
    renderKnowledge();
    content.querySelector(".map-filter[aria-pressed=true]")?.focus({preventScroll:true});
  }));
  content.querySelector(".map-index-link").addEventListener("click",()=>{
    const index = content.querySelector(".concept-index");
    index.focus({preventScroll:true});
    index.scrollIntoView({block:"start"});
  });
  const selected = layer==="mentions" ? ids.get(view.selectedDraftTerm) : view.selectedTerm;
  const connected = new Set(shown.flatMap(e=>[e.source,e.target]));
  const initial = nodes.find(n=>n.definition && connected.has(n.id)) || nodes.find(n=>connected.has(n.id)) || nodes[0];
  inspect(byTerm.has(selected) ? selected : initial.id);
}
function ontologyPanel() {
  const ontology = state.review?.ontology;
  if (!ontology || state.review.stale) return "";
  const types = new Map(ontology.types.map(type => [type.id,type]));
  return `<details class="panel ontology-panel"><summary>${esc(t("ontology"))}</summary>
    <h3>${esc(t("ontologyTypes"))}</h3><ul>${ontology.types.map(type => `<li>${esc(typePath(type.id,types))}</li>`).join("")}</ul>
    ${ontology.signatures.length ? `<h3>${esc(t("ontologySignatures"))}</h3><ul>${ontology.signatures.map(signature =>
      `<li>${esc(signature.label)} · ${esc(types.get(signature.domain)?.label)} → ${esc(types.get(signature.range)?.label)}
      · ${esc(t("ontologySupport"))} ${signature.support} · ${new Intl.NumberFormat(view.language,{style:"percent"}).format(signature.confidence)}</li>`).join("")}</ul>` : ""}</details>`;
}
async function runSearch(withAnswer=false) {
  const input = content.querySelector("#knowledge-query");
  const query = input?.value.trim();
  if (!query) { input?.focus(); return; }
  view.searchQuery = query;
  view.answer = null;
  const project = view.project;
  if (withAnswer) {
    view.searchResult = null;
    renderSearchResults();
    await startJob("answer",{q:query});
    return;
  }
  const output = content.querySelector("#search-results");
  output.textContent = t("loading");
  try {
    const result = await api("search",null,{q:query});
    if (view.project !== project || view.searchQuery !== query) return;
    view.searchResult = result;
    renderSearchResults();
  } catch (error) { output.textContent = error.message; }
}

function dialog(title, body) {
  modal.innerHTML = `<header class="modal-head"><h2 id="modal-heading">${esc(title)}</h2>
    ${iconButton(t("close"),"cross","close")}</header><div class="modal-content">${body}</div>`;
  if (!modal.open) modal.showModal();
  modal.scrollTop = 0;
}
function labeled(key, field, attrs="", value="", element="input") {
  const opening = `<${element} name="${field}" ${attrs}`;
  return `<label class="form-label">${esc(t(key))}${element === "textarea" ? opening + ">" + esc(value) + "</textarea>" :
    opening + ` value="${esc(value)}">`}</label>`;
}
function formFooter(label, extra="") {
  return `<div class="modal-actions">${button(t("cancel"),"","close")}<button class="btn primary" type="submit">${esc(label)}</button>${extra}</div><p data-form-error role="alert" hidden></p>`;
}
function bindForm(selector, handler) {
  const form = modal.querySelector(selector);
  form.addEventListener("submit", async event => {
    event.preventDefault();
    const error = form.querySelector("[data-form-error]");
    const submits = [...form.querySelectorAll("[type=submit]")];
    const data = Object.fromEntries(new FormData(form,event.submitter));
    submits.forEach(button => { button.disabled = true; });
    if (error) error.hidden = true;
    try {
      await handler(data, form);
    } catch (exc) {
      if (error) {
        const messages = new Map([
          ["Unreadable PDF",tr("Не удалось прочитать PDF. Добавьте полный текст вручную.","Cannot read the PDF. Paste the complete paper instead.")],
          ["Project is busy",tr("Дождитесь завершения активной задачи в этом проекте.","Wait for the active job in this project to finish.")],
          ["Invalid model ID",tr("Проверьте ID модели. Пробелы недопустимы.","Check the model ID. Spaces are not allowed.")],
          ["Key variable must be OPENAI_API_KEY or REVIEW_<NAME>_API_KEY",tr("Введите OPENAI_API_KEY или REVIEW_<ИМЯ>_API_KEY.","Enter OPENAI_API_KEY or REVIEW_<NAME>_API_KEY.")],
        ]);
        error.hidden=false;
        error.textContent=messages.get(exc.message) || exc.message;
        error.tabIndex=-1;
        error.focus();
        error.scrollIntoView({block:"nearest"});
      }
      else announce(exc.message);
    } finally { submits.forEach(button => { button.disabled = false; }); }
  });
}
let sourceDraft;
function openPaper(id, back=false) {
  const p = byId(id);
  if (!p) return;
  const draft = back && sourceDraft?.project===view.project && sourceDraft.id===id ? sourceDraft.text : p.note;
  sourceDraft=null;
  dialog(p.title, `<p>${esc((p.authors ?? []).join(", "))}${p.year ? " · " + esc(p.year) : ""}</p>
    <p>${esc(description(p))}</p>
    ${p.triage?.[view.language] ? `<p class="state-note">${esc(p.triage[view.language])}</p>` : ""}
    <div class="graph-side-actions">${external(p.url,t("source"),"btn small")}
    ${button(t("related"),"search","related","small",`data-id="${esc(p.id)}"`)}
    ${button(t("viewSource"),"file","saved-source","small",`data-id="${esc(p.id)}"`)}
    ${button(t("importText"),"plus","paste","small",`data-id="${esc(p.id)}"`)}
    ${p.arxiv ? button(t(hosted() ? "importHtml" : "importPdf"),"download","import","small",`data-id="${esc(p.id)}"`) : ""}</div>
    <details class="saved-guide"><summary>${tr("Слайды статьи","Paper slides")}</summary></details>
    <form id="paper-form" class="modal-actions" data-paper="${esc(p.id)}">
    ${labeled("notes","note",'maxlength="2500"',draft,"textarea")}
    <button class="btn" type="submit">${esc(t("save"))}</button></form>
    <h3>${esc(t("decision"))}</h3><p class="field-hint">${esc(t("externalSearch"))} ${esc(t("searchCost"))}</p><div class="choice-list">${[...buckets,{status:"inbox",icon:"layers"}].map(b =>
      button(t(b.status),b.icon,"move", b.status === p.status ? "small current" : "small",
      `data-status="${b.status}" data-id="${esc(p.id)}" ${b.status === p.status ? 'aria-pressed="true"' : ""}`)).join("")}</div>`);
  const guide=modal.querySelector(".saved-guide");
  if (guide) guide.ontoggle=()=>{
    if(!guide.open || guide.querySelector("article")) return;
    const article=document.createElement("article");
    article.className="saved-card";
    article.innerHTML=gallery(p,view.language,"",external(p.url),false,false,p.status!=="exclude" && canMakeCards(),"saved-details");
    guide.append(article);
    bindGallery(article,p,view.language,view.project,api,announce,state.capabilities?.agentCards);
  };
  bindForm("#paper-form", data => decide(p.id,p.status,data.note));
}
async function openSavedSource(id, block, version, offset=0, trigger=null) {
  const p = byId(id), project = view.project;
  if (!p) return;
  if (trigger) trigger.disabled = true;
  let source;
  try {
    source = await api("source",null,{paper:id,offset,...(block ? {block} : {}),...(version ? {version} : {})});
  } finally { if (trigger) trigger.disabled = false; }
  if (project !== view.project || (trigger && (!trigger.isConnected || !modal.open))) return;
  if (!trigger) {
    const form=modal.querySelector("#paper-form");
    sourceDraft=modal.open && form?.dataset.paper===id ? {project,id,text:form.elements.note.value} : null;
  }
  const first = source.offset ?? 0, end = first + source.blocks.length;
  const pageButton = (key, glyph, start) => button(t(key),glyph,"source-page","small",
    `data-id="${esc(id)}" data-version="${esc(source.version)}" data-offset="${start}"`);
  const count = block || !source.blocks.length ? source.total : `${first + 1}–${end} / ${source.total}`;
  dialog(t("sourceText"), `<p>${esc(p.title)}</p><p>${esc(t(source.kind))} · ${esc(t("sourceCount"))} ${count} ${external(source.url)}</p>
    ${source.blocks.length ? source.blocks.map(b => `<div class="source-block"><small>${esc(b.id)}</small><p>${esc(b.text)}</p></div>`).join("") : `<p>${esc(t("emptySource"))}</p>`}
    <div class="modal-actions">${button(t("prev"),"left","back-paper","small",`data-id="${esc(id)}"`)}
    ${!block && first > 0 ? pageButton("previousBlocks","left",Math.max(0,first - 12)) : ""}
    ${!block && end < source.total ? pageButton("nextBlocks","right",end) : ""}</div>`);
  if (trigger) {
    const heading = modal.querySelector("#modal-heading");
    heading.tabIndex = -1;
    heading.focus({preventScroll:true});
  }
}
function openExcerpt(id,full=false) {
  const p = byId(id);
  if (!p) return;
  dialog(t("importText"), `<form id="excerpt-form"><p>${esc(p.title)}</p>
    ${labeled("sourceUrl","url",'type="url" maxlength="900"',p.url)}
    ${p.guide && p.status==="inbox" && canMakeCards()?
      `<small>${tr("При изменении текста модель карточек получит до 12 000 знаков для новой серии.","If you change the text, the card model will receive up to 12,000 characters for a new guide.")}</small>`:""}
    ${hosted()?"":`<label class="form-label">${tr("PDF с текстовым слоем, до 16 МБ","Searchable PDF, up to 16 MB")}<input type="file" name="pdf" accept=".pdf,application/pdf"></label>`}
    ${labeled("sourceText","text",'required rows="7"',"","textarea")}
    <label class="review-cache"><input type="checkbox" name="fullText" ${full?"required":""}>
      ${tr("Я вставил полный текст статьи","I pasted the complete paper")}</label>
    <p class="field-hint">${tr("В обзор попадут только полные тексты. Короткую выдержку можно сохранить для поиска.","Only complete papers are used for the review. You can save an excerpt for search.")}</p>
    ${formFooter(t("save"))}</form>`);
  const fields = modal.querySelector("#excerpt-form").elements;
  fields.pdf?.addEventListener("change",()=>{
    const chosen=Boolean(fields.pdf.files.length);
    fields.text.disabled=fields.fullText.disabled=fields.url.disabled=chosen;
    fields.fullText.checked=chosen;
  });
  bindForm("#excerpt-form", async data => {
    if (data.pdf?.size>16000000) throw new Error(tr("PDF превышает 16 МБ.","PDF exceeds 16 MB."));
    if (data.text?.length>260000) throw new Error(tr("Допускается до 260 000 знаков.","The limit is 260,000 characters."));
    if (full && !data.pdf?.name && data.fullText!=="on") throw new Error(t("fullTextRequired"));
    const saved = data.pdf?.name ? await api("pdf",data.pdf,{paper:id}) :
      await api("source",{paper:id,url:data.url,text:data.text,fullText:data.fullText==="on"});
    if (data.pdf?.name || data.fullText==="on") {
      const topic=topicJobs(view.project);
      if (topic.missing) {
        topic.missing=topic.missing.filter(pid=>pid!==id);
        if (!topic.missing.length) topic.missing=null;
      }
    }
    await load();
    if (full) modal.close();
    else openPaper(id);
    announceSaved(saved, full ? tr("Источник сохранён. Повторите сборку обзора.","Source saved. Build the review again.") : t("done"));
  });
}
function openJournal() {
  const records = state.decisions.filter(d => byId(d.paper));
  const result = state.lastAnswer;
  const last = result ? '<p class="state-note">'+esc(result.answer ? t("answer")+" · "+result.citations.length : t("noAnswer")+" · "+tr("Фрагментов найдено","Passages retrieved")+" "+(result.retrieved ?? 0))+'</p>' : "";
  dialog(t("journal"),last+`<div class="dialog-table">${records.length ? records.map(d => `<button type="button" data-action="paper" data-id="${esc(d.paper)}" data-status="${esc(d.new_status)}"><span>${esc(byId(d.paper).title)}</span><small>${esc(t(d.noteOnly ? "noteEdited" : d.new_status))}</small></button>`).join("") :
    `<p>${esc(t("noJournal"))}</p>`}</div>${button(undoLabel(),"undo","undo","",records.length ? "" : "disabled")}`);
}
function openDiscovery(seed) {
  const search = config().search;
  const choose = !seed && !hosted() && (search?.provider !== "opencode" || !search.model);
  const openCode = {provider:"opencode"};
  dialog(t(seed?"related":"find"), `<form id="discover-form">
    ${seed ? `<p>${esc(t("seed"))} · ${esc(byId(seed).title)}</p><p>${esc(t("externalHelp"))}</p>` :
      `<p>${esc(t("titleLookup"))}</p>${labeled("searchLabel","query",`required maxlength="350" placeholder="${esc(t("searchPlaceholder"))}"`)}`}
    ${choose ? `<p class="field-hint">${esc(t("titleRouteHint"))}</p>${routePanel("search",openCode)}` :
      `<p class="field-hint">${esc(t("searchRoute"))} · ${esc(routeLabel(search))}</p>`}
    <p class="field-hint">${esc(t("searchCost"))}</p>
    ${formFooter(t("startSearch"),seed?"":button(t("manual"),"file","manual","small"))}</form>`);
  const panel = choose ? bindRoutePanels({search:openCode})[0] : null;
  if (panel) panel.querySelector(".provider").disabled = true;
  bindForm("#discover-form", async data => {
    if (topicJobs(view.project).active) throw new Error(t("searchBusy"));
    if (!seed && !data.query.trim()) throw new Error(t("searchLabel"));
    const request = seed ? {intent:"similar",seed} : {intent:"title",query:data.query.trim()};
    if (panel) {
      request.openCode = getRoute(panel);
      requireLaunchable(request.openCode,panel);
    }
    await startJob("discover",request,true);
    modal.close();
    go("board");
  });
}
function openManual() {
  dialog(t("addPaper"),`<form id="manual-form">
    ${labeled("identifier","identifier",'required maxlength="280"')}
    ${labeled("titleOptional","title",'maxlength="350"')}
    ${labeled("abstractOptional","abstract",'maxlength="11000"',"","textarea")}
    ${formFooter(t("addPaper"))}</form>`);
  bindForm("#manual-form", async data => {
    let saved = await api("papers",{...data,confirmUpdate:false});
    if (saved.confirmUpdate) {
      if (!confirm(tr("Публикация уже есть. Заменить её данные и сбросить слайды? Решение и заметка сохранятся.",
        "Replace this publication’s details and reset its slides? Its decision and note will be kept."))) return;
      saved = await api("papers",{...data,confirmUpdate:true});
    }
    modal.close();
    go("board");
    await load();
    announceSaved(saved,t("done"));
  });
}
function hostedModelNote() {
  if (mobile) return `<p class="state-note">${tr(
    "Статьи можно искать без ключа. Для слайдов и обзора выберите API и модель. Провайдер получит запрос и тексты статей и может списать плату за обработку.",
    "Search without a key, or select an API and model for slides and reviews. The provider receives your query and article text and may charge for processing.")}</p>`;
  return hosted() ? `<p class="state-note">${esc(t("hostedModelInfo"))}
    <a target="_blank" rel="noopener noreferrer" href="${releasePage}">${esc(t("desktopDownload"))}</a></p>` : "";
}
function projectFolderInput() {
  if (!localProjects()) return "";
  const previous = memo("workspace-parent","");
  return `<div class="workspace-input"><label class="form-label">${esc(t("parentFolder"))}
    <input name="parentFolder" value="${esc(previous)}" placeholder="${esc(state.capabilities.defaultWorkspace)}" maxlength="4096" autocomplete="off"></label>
    ${state.capabilities.folderPicker ? button(t("browseFolder"),"folder","choose-folder") : ""}
    <small class="field-hint">${esc(t("parentFolderHint"))}</small></div>`;
}
function workspaceDetails() {
  const location = state.project.workspace;
  if (!location) return "";
  return `<div class="workspace-info"><span><strong>${esc(t("workspaceFolder"))}</strong><code>${esc(location)}</code></span>
    ${desktop() ? button(t("openFolder"),"folder","open-folder","small") : ""}</div>`;
}
function photoConsent(enabled=false) {
  if (!state.capabilities?.agentCards || !state.capabilities?.cardPhotos) return "";
  return `<label class="inline-choice"><input type="checkbox" name="autoPhotos" ${enabled?"checked":""}>
    ${tr("Автоматически отправлять название и подписи в OpenAI Images. Один платный запрос на каждую новую серию. Без этой опции агент строит схемы.",
    "Automatically send titles and captions to OpenAI Images. One paid request per new series. Otherwise the agent draws diagrams.")}</label>`;
}
function openNewProject() {
  const project = view.project;
  const prior = config();
  const search = prior.search?.provider && prior.search.provider !== "builtin" ? prior.search : {provider:hosted() ? "builtin" : "opencode"};
  const withoutRun = localProjects() || mobile ? `<button class="btn" type="submit" name="without-run" value="1">${esc(t("createOnly"))}</button>` : "";
  dialog(t("newProject"),`<form id="project-form">${mobile?"":`<p>${esc(t("researchFlow"))}</p>`}
    ${hostedModelNote()}
    ${labeled("projectName","title",'required maxlength="150"')}
    ${labeled("newQuestion","question",'maxlength="900"',"","textarea")}
    <label class="form-label">${esc(t("lang"))}<select name="language"><option value="ru" ${view.language === "ru" ? "selected" : ""}>Русский</option><option value="en" ${view.language === "en" ? "selected" : ""}>English</option></select></label>
    ${projectFolderInput()}${routePanel("search",search)}
    <label class="inline-choice"><input type="checkbox" name="reuse-search" ${canVerify() ? "" : "checked"}>${esc(t("reuseModel"))}</label>
    ${routePanel("cards")}${photoConsent()}
    ${formFooter(t("createResearch"),withoutRun)}</form>`);
  const panels = bindRoutePanels({search});
  const searchSelect = panels[0].querySelector(".provider");
  searchSelect.addEventListener("change", () => {
    const box = modal.querySelector('[name="reuse-search"]');
    box.disabled = searchSelect.value === "builtin";
    box.checked = searchSelect.value !== "builtin" && !canVerify();
  });
  const form = modal.querySelector("#project-form");
  form.querySelector('[name="reuse-search"]').disabled = searchSelect.value === "builtin";
  bindForm("#project-form", async data => {
    const routes = formRoutes(panels);
    if (!data["without-run"]) {
      for (const panel of panels) requireLaunchable(routes[panel.dataset.role],panel);
    }
    const verify = data["reuse-search"] ? routes.search : (prior.verify || {provider:"builtin"});
    const next = await api("projects", {title:data.title,question:data.question,language:data.language,
      parentFolder:data.parentFolder,autoPhotos:data.autoPhotos==="on",...routes,verify});
    if (data.parentFolder?.trim()) remember("workspace-parent",data.parentFolder.trim());
    if (view.project === project && form.isConnected) {
      modal.close();
      await switchProject(next.id);
    } else if (state) await load({incoming:true});
    if (!data["without-run"]) await startJob("research",{},false,next.id);
    else announce(t("projectCreated"));
  });
}

function providerLogo(id) {
  return brandIcons.has(id) ? `<img alt="" src="/icons/${id}.svg">` : icon(id === "api" ? "link" : "layers",18);
}
function routePanel(role, route) {
  const cards = role === "cards";
  if (cards && !state.capabilities?.agentCards) return "";
  const id = route?.provider || "builtin";
  const option = key => `<option value="${key}" ${id === key ? "selected" : ""}>${esc(cards && key==="builtin" ? t("inheritSearch") : titleForProvider(key))}</option>`;
  const group = (label, keys) => `<optgroup label="${esc(t(label))}">${keys.map(option).join("")}</optgroup>`;
  return `<fieldset class="route-fields" data-role="${role}"><legend>${esc(t(role + "Route"))}</legend>
    <div class="provider-line"><span class="provider-logo" aria-hidden="true">${providerLogo(id)}</span>
      <select class="provider" aria-label="${esc(t(role + "Route"))}">${cards ? ["builtin","codex","opencode"].map(option).join("") : hosted() ? ["builtin","api"].map(option).join("") :
        option("builtin") + group("subscriptionGroup",Object.keys(cliHelp)) + group("localGroup",[...localProviders]) + option("api")}</select></div>
    ${cards ? `<small class="field-hint">${esc(t("cardsHint"))}</small>` : ""}
    <label class="form-label opencode-auth">${esc(t("openCodeMode"))}<select class="auth-mode">
      <option value="account" ${route?.auth !== "configured" ? "selected" : ""}>${esc(t("openCodeAccount"))}</option>
      <option value="configured" ${route?.auth === "configured" ? "selected" : ""}>${esc(t("openCodeConfigured"))}</option></select>
      <small class="field-hint auth-hint"></small></label>
    <div class="route-url">
      ${mobile ? `<label class="form-label">${tr("Поставщик API","API provider")}<select class="endpoint">
        ${Object.entries(mobile.providers).map(([name,base])=>`<option value="${esc(base)}" ${route?.baseUrl===base?"selected":""}>${esc(name)}</option>`).join("")}
        </select></label><button type="button" class="btn mobile-key"></button>` : `
      <label class="form-label">${esc(t("apiUrl"))}<input class="endpoint" aria-label="${esc(t("apiUrl"))}" type="url" maxlength="480" placeholder="https://api.example.com/v1" value="${esc(route?.baseUrl ?? providerUrls[id] ?? "")}"></label>
      <label class="form-label">${esc(t("keyEnv"))}<input class="key-env" maxlength="75" placeholder="REVIEW_PROVIDER_API_KEY" value="${esc(route?.keyEnv || "")}"></label>`}</div>
    <div class="model-line"><input class="model" type="text" list="models-${role}" maxlength="210" aria-label="${esc(t("model") + " · " + t(role + "Route"))}" placeholder="${esc(t("modelDefault"))}" value="${esc(route?.model || "")}">
    <datalist id="models-${role}"></datalist>${iconButton(t("refreshModels"),"refresh","models",`data-role="${role}"`)}</div>
    <label class="form-label model-choice" hidden>${esc(t("modelCatalog"))}
      <select class="catalog-models"></select></label>
    <label class="form-label reasoning-choice" hidden>${esc(t("reasoningEffort"))}
      <select class="reasoning-effort"></select></label>
    <small class="field-hint variant-hint" hidden></small>
    <div class="connection-line" aria-live="polite"><small class="catalog-state"></small><span class="cli-tools"></span></div></fieldset>`;
}
function getRoute(panel) {
  const provider = panel.querySelector(".provider").value;
  const model = panel.querySelector(".model").value.trim();
  const [base,variant] = provider === "opencode" ? model.split("#",2) : [model];
  const labels = catalogLabels.get(panel);
  const modelLabel = variant && labels?.has(base) ? labels.get(base) + " · " + variant : labels?.get(model);
  const reasoningEffort = panel.querySelector(".reasoning-effort").value;
  return {provider, model, ...(modelLabel && modelLabel !== model ? {modelLabel} : {}),
    baseUrl:panel.querySelector(".endpoint").value.trim(),keyEnv:panel.querySelector(".key-env")?.value.trim() || "",
    ...(provider === "codex" && reasoningEffort ? {reasoningEffort} : {}),
    ...(provider === "opencode" ? {auth:panel.querySelector(".auth-mode").value} : {})};
}
function formRoutes(panels) {
  const routes = Object.fromEntries(panels.map(panel => [panel.dataset.role,getRoute(panel)]));
  if (mobile) for (const panel of panels) requireLaunchable(routes[panel.dataset.role],panel);
  if (routes.cards?.provider==="opencode" && !routes.cards.model) throw new Error(t("cardsRoute")+" · "+t("pickModelFirst"));
  return routes;
}
function renderModelSelection(panel, effort=panel.querySelector(".reasoning-effort").value) {
  const {provider,model} = getRoute(panel);
  const openCode = provider === "opencode";
  const [base,variant=""] = openCode ? model.split("#",2) : [model];
  const catalog = panel.querySelector(".catalog-models");
  if ([...catalog.options].some(option => option.value === model)) catalog.value = model;
  else catalog.value = [...catalog.options].some(option => option.value === base) ? base : "";
  const hint = panel.querySelector(".variant-hint");
  hint.hidden = !openCode;
  hint.textContent = variant ? t("openCodeVariant") + " · #" + variant : t("openCodeVariantHint");
  const catalogInfo = catalogEfforts.get(panel);
  const showEffort = provider === "codex" || (openCode && !catalogInfo?.legacyOpenCode);
  panel.querySelector(".reasoning-choice").hidden = !showEffort;
  const select = panel.querySelector(".reasoning-effort");
  select.disabled = openCode && !base;
  if (!showEffort) return select.replaceChildren();
  const advertised = catalogInfo?.efforts[base || catalogInfo.defaultModel];
  const options = Array.isArray(advertised) ? advertised : openCode ? [] : codexEfforts;
  select.replaceChildren(new Option(t("reasoningDefault"),""), ...options.map(value => new Option(value,value)));
  if (openCode) {
    if (base && !variant && !options.length) {
      select.disabled = true;
      hint.textContent = t("openCodeNoPresets");
    }
    if (variant && !options.includes(variant)) select.add(new Option(variant,variant));
    select.value = variant;
    return;
  }
  select.value = options.includes(effort) ? effort : "";
}
function refreshRouteView(panel, effort) {
  const {provider,auth} = getRoute(panel);
  const externalRoute = provider === "api" || localProviders.has(provider);
  panel.querySelector(".provider-logo").innerHTML = providerLogo(provider);
  panel.querySelector(".route-url").hidden = !externalRoute;
  panel.querySelector(".opencode-auth").hidden = provider !== "opencode";
  panel.querySelector(".auth-hint").textContent = t(auth === "configured" ? "openCodeConfiguredHint" : "openCodeAccountHint");
  const modelLine = panel.querySelector(".model-line");
  if (provider!=="codex") modelLine.after(panel.querySelector(".model-choice"));
  panel.querySelector(".model-choice").hidden = true;
  panel.querySelector(".catalog-models").replaceChildren();
  modelLine.hidden = provider === "builtin";
  modelLine.querySelector(".model").placeholder = externalRoute || provider === "opencode" ? t("modelId") : t("modelDefault");
  panel.querySelector(".catalog-state").textContent = provider === "builtin" && panel.dataset.role!=="cards" ? t("builtinDescription") : "";
  panel.querySelector(".cli-tools").innerHTML = cliPickerButton(panel,provider);
  delete panel.dataset.auth;
  catalogRequests.delete(panel);
  catalogEfforts.delete(panel);
  renderModelSelection(panel,effort);
}
const connectionText = {
  account:"accountReady", configured:"configuredReady", local:"localReady", api:"apiReady",
  login_required:"loginRequired", other_account:"differentBilling", not_installed:"cliMissing",
  endpoint_unavailable:"endpointUnavailable", incompatible:"cliUpdate", timeout:"connectionTimeout",
  quota:"quotaReached", catalog_unavailable:"catalogError", model_unavailable:"modelUnavailable",
  variant_unavailable:"variantUnavailable",
};
const cliIssues = new Set(["login_required","other_account","not_installed","endpoint_unavailable","incompatible"]);
function requireLaunchable(route,panel) {
  if (mobile && route.provider==="api" && !mobile.hasKey(route.baseUrl)) throw new Error(tr("Добавьте ключ API.","Add an API key."));
  if ((localProviders.has(route.provider) || ["opencode","api"].includes(route.provider)) && !route.model) {
    throw new Error(t("pickModelFirst"));
  }
  if (cliIssues.has(panel.dataset.auth)) throw new Error(t(connectionText[panel.dataset.auth]));
}
function cliPickerButton(panel,provider) {
  return state?.capabilities?.cliPicker && (cliHelp[provider] || localProviders.has(provider)) ?
    `${button(t("chooseCli"),"folder","choose-cli","small",`data-role="${panel.dataset.role}"`)}` : "";
}
function connectionStatus(panel, route, result) {
  const status = panel.querySelector(".catalog-state");
  panel.dataset.auth = result.auth || "";
  const code = connectionText[result.auth];
  const catalog = ({catalog:"modelsAvailable", aliases:"aliasesOnly",not_installed:"cliMissing"})[result.mode];
  status.textContent = [code && t(code),["account","configured"].includes(result.auth) && !result.models.length && t("catalogError"),
    !code && !catalog && t("catalogError"),
    result.mode === "aliases" && t("aliasesOnly"),result.models.length && t("modelsLoaded") + " " + result.models.length,
    result.version && "v" + result.version].filter(Boolean).join(" · ") || (catalog ? t(catalog) : t("catalogError"));
  const help = cliHelp[localProviders.has(route.provider) ? "opencode" : route.provider];
  if (!help) return;
  const [command,docs] = help;
  const missing = result.mode === "not_installed";
  panel.querySelector(".cli-tools").innerHTML = `<a href="${docs}" target="_blank" rel="noopener noreferrer">${esc(t(missing ? "installCli" : "cliDocs"))}</a>
    ${cliPickerButton(panel,route.provider)}
    ${missing || localProviders.has(route.provider) ? "" : desktop() ?
      button(t("cliLogin"),"external","agent-login","small",`data-provider="${route.provider}"`) :
      `<code title="${esc(t("terminalLogin"))}">${esc(command)}</code>`}`;
}
// Codex serves the same catalog for search, verification and slides. One CLI refresh
// is enough even if all three selectors open together or refresh is pressed again.
let codexRefresh;
async function fetchModels(panel) {
  const route = getRoute(panel);
  if (route.provider === "builtin" || (route.provider === "api" && !route.baseUrl)) return;
  if (mobile) {
    const key=mobile.hasKey(route.baseUrl);
    panel.querySelector(".mobile-key").textContent=key ? tr("Изменить ключ API","Edit API key") : tr("Добавить ключ API","Add API key");
    if (!key) return;
  }
  const status = panel.querySelector(".catalog-state");
  const request = {};
  catalogRequests.set(panel,request);
  status.textContent = t("loadingModels");
  const fingerprint = JSON.stringify(route);
  const current = () => panel.isConnected && catalogRequests.get(panel) === request;
  const codex=route.provider==="codex";
  const select=panel.querySelector(".catalog-models");
  function display(result) {
    const labels = new Map(result.models.map(model => [model,result.modelLabels?.[model] || model]));
    panel.querySelector("datalist").replaceChildren(...result.models.map(model => new Option(labels.get(model),model)));
    if (!mobile && result.models.length && JSON.stringify(getRoute(panel)) === fingerprint && !route.model &&
        (route.provider === "api" || localProviders.has(route.provider))) panel.querySelector(".model").value = result.models[0];
    const defaultLabel=labels.get(result.defaultModel);
    const first=codex?t("modelDefault")+(defaultLabel?" · "+defaultLabel:""):t("pickListedModel");
    select.replaceChildren(new Option(first,""),
      ...result.models.map(model => new Option(codex || labels.get(model) === model ? labels.get(model) : `${labels.get(model)} · ${model}`,model)));
    if (route.model && route.modelLabel && !labels.has(route.model)) labels.set(route.model,route.modelLabel);
    catalogLabels.set(panel,labels);
    if (result.defaultModel && !getRoute(panel).model) panel.querySelector(".model").placeholder = labels.get(result.defaultModel) || t("modelDefault");
    catalogEfforts.set(panel,{efforts:result.reasoningEfforts || {}, defaultModel:result.defaultModel,
      legacyOpenCode:route.provider === "opencode" && /^v?[01]\./.test(result.version)});
    renderModelSelection(panel);
    panel.querySelector(".model-choice").hidden = result.models.length === 0;
    if (codex) panel.querySelector(".model-line").before(panel.querySelector(".model-choice"));
  }
  const lookup=()=>api("catalog",null,{...route,role:panel.dataset.role});
  try {
    if (codex && !select.options.length) {
      const preview=await api("catalog",null,{provider:"codex",cached:1,role:panel.dataset.role}).catch(()=>null);
      if (!current()) return;
      if (preview?.models?.length) {
        display(preview);
        status.textContent=tr("Модели из Codex · обновляем список…","Codex models · refreshing…");
      }
    }
    const result=await (codex ? codexRefresh ??= lookup().finally(()=>{codexRefresh=null;}) : lookup());
    if (!current()) return;
    const keep=codex && !result.models.length && select.options.length>1;
    if (!keep) display(result);
    connectionStatus(panel,route,result);
    if (keep) status.textContent=[connectionText[result.auth] && t(connectionText[result.auth]),
      tr("Показан сохранённый список Codex. Доступность не подтверждена.","Showing cached Codex models. Availability unconfirmed.")].filter(Boolean).join(" · ");
  } catch (error) {
    if (current()) status.textContent = error.message;
  }
}
function bindRoutePanels(current) {
  const panels = [...modal.querySelectorAll(".route-fields")];
  for (const panel of panels) {
    const saved = current[panel.dataset.role];
    refreshRouteView(panel,saved?.reasoningEffort || "");
    if (saved?.model && saved.modelLabel) catalogLabels.set(panel,new Map([[saved.model,saved.modelLabel]]));
    const select = panel.querySelector(".catalog-models");
    const model = panel.querySelector(".model");
    if (mobile) {
      const endpoint=panel.querySelector(".endpoint");
      endpoint.addEventListener("change",()=>{
        model.value="";
        panel.querySelector("datalist").replaceChildren();
        refreshRouteView(panel);
        fetchModels(panel);
      });
      panel.querySelector(".mobile-key").onclick=async()=>{
        await mobile.edit(endpoint.value,view.language);
        for (const peer of panels) if (getRoute(peer).baseUrl===endpoint.value) {
          refreshRouteView(peer);
          fetchModels(peer);
        }
      };
    }
    select.addEventListener("change", () => {
      if (select.value || getRoute(panel).provider==="codex") model.value = select.value;
      renderModelSelection(panel);
    });
    model.addEventListener("input", () => renderModelSelection(panel));
    panel.querySelector(".reasoning-effort").addEventListener("change", event => {
      if (panel.querySelector(".provider").value !== "opencode") return;
      const base = model.value.trim().split("#",1)[0];
      const variant = event.target.value;
      model.value = variant && base ? base + "#" + variant : base;
      renderModelSelection(panel);
    });
    panel.querySelector(".provider").addEventListener("change", () => {
      const currentProvider = getRoute(panel).provider;
      const previous = current[panel.dataset.role]?.provider === currentProvider ? current[panel.dataset.role] : {};
      catalogLabels.delete(panel);
      if (previous.model && previous.modelLabel) catalogLabels.set(panel,new Map([[previous.model,previous.modelLabel]]));
      panel.querySelector(".endpoint").value = previous.baseUrl || (mobile ? Object.values(mobile.providers)[0] : providerUrls[currentProvider]) || "";
      if (!mobile) panel.querySelector(".key-env").value = previous.keyEnv || "";
      panel.querySelector(".model").value = previous.model || "";
      panel.querySelector(".auth-mode").value = previous.auth || "account";
      panel.querySelector("datalist").replaceChildren();
      refreshRouteView(panel,previous.reasoningEffort || "");
      fetchModels(panel);
    });
    panel.querySelector(".auth-mode").addEventListener("change", () => {
      panel.querySelector(".model").value = "";
      panel.querySelector("datalist").replaceChildren();
      refreshRouteView(panel);
      fetchModels(panel);
    });
    for (const field of panel.querySelectorAll(".route-url input")) {
      field.addEventListener("change", () => {
        panel.querySelector("datalist").replaceChildren();
        refreshRouteView(panel);
        fetchModels(panel);
      });
    }
    fetchModels(panel);
  }
  return panels;
}
let audio;
function cue(hz) {
  if (memo("sound","on")==="off" || !window.AudioContext) return;
  try {
    audio ??= new AudioContext();
    if (audio.state==="suspended") void audio.resume().catch(()=>{});
    const tone=audio.createOscillator(), gain=audio.createGain(), now=audio.currentTime;
    tone.frequency.value=hz;
    gain.gain.setValueAtTime(0,now);
    gain.gain.linearRampToValueAtTime(.032,now+.009);
    gain.gain.exponentialRampToValueAtTime(.0001,now+.16);
    tone.connect(gain).connect(audio.destination);
    tone.start(now);
    tone.stop(now+.17);
  } catch { /* Audio may be unavailable in embedded webviews. */ }
}
function openSettings() {
  const current = config();
  const embedders = supportedEmbedders();
  dialog(t("settings"),`<form id="settings-form">
    <label class="form-label">${esc(t("lang"))}<select name="language"><option value="ru" ${view.language === "ru" ? "selected" : ""}>Русский</option><option value="en" ${view.language === "en" ? "selected" : ""}>English</option></select>
    <span class="field-hint">${esc(t("langHint"))}</span></label>
    <label><input name="sound" type="checkbox" ${memo("sound","on")==="on"?"checked":""}> ${tr("Звуки интерфейса","Interface sounds")}</label>
    ${hostedModelNote()}${workspaceDetails()}
    ${routePanel("search",current.search)}${routePanel("cards",current.cards)}${photoConsent(current.autoPhotos)}${routePanel("verify",current.verify)}
    <label class="form-label">${esc(t("embedding"))}<select name="embedding">${embedders.map(key =>
      `<option value="${key}" ${(current.embedding || "lexical") === key ? "selected" : ""}>${esc(t(key))}</option>`).join("")}</select>
      ${embedders.length > 1 ? `<small class="field-hint" id="embedding-hint"></small>` : ""}</label>
    ${formFooter(t("save"))}</form>`);
  const panels = bindRoutePanels(current);
  const embedder = modal.querySelector('[name="embedding"]');
  const hint = modal.querySelector("#embedding-hint");
  if (hint) {
    const showHint = () => {
      hint.textContent = embedder.value === "lexical" ? "" : t(embedder.value === "frida" ? "fridaDownload" : "embeddingDownload");
      hint.hidden = !hint.textContent;
    };
    embedder.addEventListener("change",showHint);
    showHint();
  }
  bindForm("#settings-form", async (data, form) => {
    const project = view.project;
    const {sound,...settings}=data;
    const saved = await api("settings",{...settings,autoPhotos:data.autoPhotos==="on",...formRoutes(panels)});
    if (view.project !== project) return;
    remember("sound",sound==="on"?"on":"off");
    view.answer = null;
    view.searchResult = null;
    await load();
    if (view.project !== project) return;
    if (form.isConnected) modal.close();
    announceSaved(saved,t("done"));
  });
}

function topicJobs(project) {
  if (!topics.has(project)) topics.set(project,{active:null,seen:null,shown:0,links:0,reload:false});
  return topics.get(project);
}
function confirmReview() {
  if (!counts("include")) return announce(tr("Сначала включите хотя бы одну статью.","Include at least one paper first."));
  if (!canVerify()) { announce(t("emptyReviewHelp")); return openSettings(); }
  const project = view.project;
  const n = counts("include");
  const search = config().search;
  const names = [search?.provider !== "builtin" && search?.model, config().verify?.model].filter(Boolean);
  dialog(t("build"),`<form id="review-form"><p><strong>${esc(paperCount(n))}</strong> · ${esc([...new Set(names)].join(" / "))}</p>
    <p>${esc(t("reviewCosts"))}${hosted()?"":" "+esc(t("reviewRetry"))}</p>
    ${hosted() ? "" : `<label class="review-cache"><input type="checkbox" name="fresh"> ${esc(t("reviewFresh"))}</label>`}
    ${formFooter(t("build"))}</form>`);
  bindForm("#review-form",async data=>{
    await startJob("build",data.fresh ? {fresh:true} : {},true,project);
    modal.close();
    if (view.project === project && view.page !== "index") go("index");
  });
}
async function startJob(kind,data={},propagate=false,project=view.project) {
  try {
    const job = await api("jobs",{kind,...data,project},{project});
    const topic = topicJobs(project);
    topic.active = {id:job.id,kind,state:"queued",data:{stage:"queued",progress:0,intent:data.intent}};
    topic.seen = job.id - 1;
    topic.shown = 0;
    topic.links = 0;
    jobTopics.add(project);
    refreshTopicActivity();
    if (view.project === project) renderJob(topic.active);
    void pollJobs();
  } catch (error) {
    if (propagate) throw error;
    if (project === view.project) announce(error.message);
  }
}
function modelIssueText(issue) {
  if (!issue) return "";
  const label = connectionText[issue.code] || ({no_search_tools:"agentNoTools",no_agent_candidates:"agentEmpty"})[issue.code];
  const reason = label ? t(label) : t("modelSearchFailed");
  return [reason,t(issue.fallback === false ? "partialAgent" : "catalogFallback")].join(" ");
}
function jobDetail(data) {
  return [
    data.activity,
    data.source && data.total && (data.source + " " + data.checked + "/" + data.total),
    data.found > 0 && t("candidatesFound") + " " + data.found,
    data.added > 0 && t("added") + " " + data.added,
    !data.activity && !data.source && !data.found && !data.added && routeLabel(data.route || config().search),
  ].filter(Boolean).join(" · ");
}
const panelAnimations = new WeakMap();
function moveResearchPanel(arena, panel, position) {
  const previous = arena.dataset.search;
  if (previous === position) return;
  const moving = previous && previous !== "idle" && position !== "idle" && !reducedMotion.matches;
  const before = moving ? panel.getBoundingClientRect() : null;
  panelAnimations.get(panel)?.cancel();
  arena.dataset.search = position;
  if (!before) return;
  const after = panel.getBoundingClientRect();
  const dx = before.x + (before.width - after.width) / 2 - after.x;
  const dy = before.y + (before.height - after.height) / 2 - after.y;
  panelAnimations.set(panel,panel.animate(
    [{transform:"translate3d(" + dx + "px," + dy + "px,0)"},{transform:"translate3d(0,0,0)"}],
    {duration:260,easing:"cubic-bezier(.22,.78,.28,1)"}
  ));
}
function renderResearch(arena, job) {
  const motion = arena.querySelector(".research-motion");
  const running = Boolean(job && isDiscovery(job.kind));
  moveResearchPanel(arena,motion,running ? (arena.querySelector(".top-card") ? "dock" : "center") : "idle");
  motion.setAttribute("aria-hidden",String(!running));
  for (const control of arena.querySelectorAll('[data-action="find"],[data-action="add"]')) control.disabled = Boolean(job);
  const cancel = motion.querySelector('[data-action="cancel-search"]');
  cancel.hidden = !running || !job.data.intent || job.data.stage==="saveResults";
  cancel.dataset.job = job?.id || "";
  if (!running) return;
  const data = job.data, stage = data.stage || "queued";
  const progress = Math.max(0,Math.min(100,data.progress ?? 0));
  const text = (selector,value) => {
    const node = motion.querySelector(selector);
    if (node.textContent !== value) node.textContent = value;
  };
  if (motion.dataset.stage !== stage) {
    motion.dataset.stage = stage;
    const glyphs = {queued:"clock",plan:"spark",catalogs:"search",references:"link",follow:"graph",rank:"layers",saveResults:"check",
      agentConnect:"clock",agentPlan:"spark",agentSearch:"search",agentReferences:"link",agentScreen:"layers",catalogFallbackStage:"search"};
    motion.querySelector(".research-orbit span").innerHTML = icon(glyphs[stage] || "search",27);
    motion.querySelector(".research-head h2").animate([{opacity:0,translate:"0 6px"},{opacity:1,translate:"0 0"}],
      {duration:matchMedia("(prefers-reduced-motion: reduce)").matches ? 1 : 230});
  }
  text(".research-head h2",job.data.intent==="similar"?t("lookingSimilar"):t(stage));
  text(".research-percent",progress + "%");
  const track = motion.querySelector(".research-track");
  track.style.setProperty("--progress",progress / 100);
  track.setAttribute("aria-valuenow",progress);
  text(".research-detail",jobDetail(data));
  text(".research-warning",modelIssueText(data.modelIssue));
  const stages = [...new Set([...(data.stages || []),stage])].filter(step => step !== "queued").slice(-6);
  const list = motion.querySelector(".research-steps");
  const markup = stages.length > 1 ? stages.map(step => `<li ${step === stage ? 'aria-current="step"' : ""}>${esc(t(step))}</li>`).join("") : "";
  if (list.innerHTML !== markup) list.innerHTML = markup;
}
function buildProgress(data) {
  const {stage,checked,total,activity}=data;
  const counted = total>0 && Number.isInteger(checked);
  const unit = stage==="extract" && !hosted() ? t("reviewPartsDone") :
    ["extract","import"].includes(stage) ? t("reviewSourcesDone") : t("reviewGroupsDone");
  let count = counted ? `${unit} ${checked} / ${total}` : "";
  if (data.active>0) {
    const status=data.draining ? tr("Ошибка. Завершаем запросы","Error. Finishing requests") : tr("В работе","In progress");
    count+=` · ${status} ${data.active} · ${Math.floor(data.elapsed/60)}:${String(data.elapsed%60).padStart(2,"0")}`;
  }
  const subject = counted && checked<total ? activity : "";
  return {count,subject};
}
function renderJob(job) {
  const arena = content.querySelector(".arena");
  const buildButton=content.querySelector('[data-action="build"]');
  if (buildButton) buildButton.disabled=job?.kind==="build";
  const busy = content.querySelector(".review-busy");
  if (busy) {
    busy.hidden=job?.kind!=="build";
    const preview=content.querySelector(".index-preview");
    const verified=busy.hidden?state.verifiedTerms:job.data.verifiedTerms;
    preview.hidden=!verified;
    if (verified) preview.querySelector("span").textContent=`${t("evidenceTerms")} · ${verified}`;
    const empty = content.querySelector(".review-empty");
    busy.classList.toggle("initial",Boolean(empty));
    if (empty) empty.closest(".index-layout").hidden=!busy.hidden;
    if (!busy.hidden) {
      const {count,subject}=buildProgress(job.data);
      const heading = [t(job.data.stage || "queued"),count].filter(Boolean).join(" · ");
      const title=busy.querySelector("h2"), detail=busy.querySelector("p"), bar=busy.querySelector("progress");
      if (title.textContent!==heading) title.textContent=heading;
      if (detail.textContent!==(subject || "")) detail.textContent=subject || "";
      bar.setAttribute("aria-label",heading);
      bar.max=job.data.total || 1;
      if (count) bar.value=job.data.checked;
      else bar.removeAttribute("value");
      const steps=busy.querySelector("ol");
      const stages=(job.data.stages || [job.data.stage]).filter(key=>["import","extract","verify","synthesize","audit","reconcile"].includes(key));
      const markup=stages.length>1 ? stages.map(key=>
        `<li ${key===job.data.stage ? 'aria-current="step"' : ""}>${esc(t(key))}</li>`).join("") : "";
      if (steps.innerHTML!==markup) steps.innerHTML=markup;
    }
  }
  if (arena) renderResearch(arena,job);
  if (!job || (arena && isDiscovery(job.kind)) || (busy && !busy.hidden)) { jobBox.hidden = true; return; }
  jobBox.hidden = false;
  const stage = job.data.stage || job.kind;
  jobBox.classList.toggle("assembling",job.kind==="build");
  if (job.kind==="build") {
    const {count,subject}=buildProgress(job.data);
    jobBox.innerHTML=`<div class="job-line"><strong>${esc(t(stage))}</strong></div>
      ${count ? `<small>${esc(count)}</small>` : ""}
      ${subject ? `<p>${esc(subject)}</p>` : ""}`;
    return;
  }
  jobBox.innerHTML = `<div class="job-line"><strong>${esc(t(stage))}</strong>
    <span>${job.data.progress ?? 0}%</span></div><progress max="100" value="${job.data.progress ?? 0}"></progress>`;
}
function jobMessage(job) {
  const data = job.data;
  if (job.state === "cancelled") return t("searchStopped");
  if (job.state === "failed") {
    if (data.code==="fulltext_required") return t("fullTextRequired");
    const label = connectionText[data.code] || (data.code === "model_required" ? "pickModelFirst" : "");
    return [label ? t(label) : (data.message || t("failed")),modelIssueText(data.modelIssue)].filter(Boolean).join(" · ");
  }
  if (isDiscovery(job.kind)) {
    const limited = [], others = [];
    for (const warning of data.warnings || []) {
      if (warning.endsWith(": HTTP 429")) limited.push(warning.slice(0,-10));
      else others.push(warning);
    }
    return [
      data.intent && !data.added ? t("noNewPapers") : t("added") + " " + (data.added ?? 0),modelIssueText(data.modelIssue),
      data.skipped && tr("Сверх лимита 15 работ","Beyond the 15-paper limit")+" · "+data.skipped,
      limited.length && t("catalogLimited") + " · " + limited.join(", "),
      others.length && t("catalogWarnings") + " · " + others.join(", "),
    ].filter(Boolean).join(" · ");
  }
  if (job.kind === "build") return [
    `${t("addedConcepts")} ${data.concepts}`,
    data.reused && `${t("reviewReused")} ${data.reused}`,
    data.omitted && !data.sourceWarnings?.length && `${t("omitted")} ${data.omitted}`,
    data.sourceWarnings?.length && `${t("partialText")} ${data.sourceWarnings.length}`,
    data.typedRelations === 0 && t("noTypedRelations"),
  ].filter(Boolean).join(" · ");
  if (job.kind === "answer" && !data.answer) return t("noAnswer")+" · "+tr("Фрагментов найдено","Passages retrieved")+" "+(data.retrieved ?? 0);
  if (job.kind === "import") return `${t("imported")} ${data.blocks}`;
  return t("completed");
}
async function pollTopic(project) {
  if (pollingTopics.has(project)) return;
  pollingTopics.add(project);
  const topic = topicJobs(project);
  try {
    const jobs = await api("jobs",null,{project});
    const latest = jobs[0], wanted = topic.active?.id;
    const active = jobs.find(j=>j.state==="running") || jobs.filter(j=>j.state==="queued").at(-1);
    if (wanted && (!latest || latest.id < wanted)) return;
    const finished = jobs.find(j=>j.id===wanted && !["running","queued"].includes(j.state));
    if (finished && active && active.id!==wanted) {
      topic.reload = true;
      if (project===view.project) announce(jobMessage(finished));
    }
    if (active && topic.active?.id !== active.id) {
      topic.shown = 0;
      topic.links = 0;
    }
    topic.active = active;
    if (active) jobTopics.add(project);
    else jobTopics.delete(project);
    if (latest && !active && latest.id > (topic.seen ?? latest.id - (wanted ? 1 : 0))) {
      topic.completion = latest;
      if (latest.kind==="build") topic.missing=latest.data.code==="fulltext_required"?latest.data.sourceWarnings:null;
      topic.reload = true;
    }
    if (latest && !active) topic.seen = latest.id;
    if (!active && !latest) topic.seen = 0;
    refreshTopicActivity();
    if (project !== view.project || !state) return;
    renderJob(active);
    const added = active?.data.added ?? 0;
    const links = active?.data.links ?? 0;
    if (active && (added !== topic.shown || links !== topic.links)) topic.reload = true;
    if (topic.reload && !drag && !view.loading && await load({incoming:true})) {
      topic.reload = false;
      topic.shown = added;
      topic.links = links;
    }
    if (project !== view.project || topic.reload || !topic.completion) return;
    const job = topic.completion;
    topic.completion = null;
    if (job.state === "done" && job.kind === "answer" && job.data.language === view.language && job.data.q === view.searchQuery) {
      view.answer = state.lastAnswer?.corpusDigest===job.data.corpusDigest ? job.data : null;
      if (["terms","knowledge"].includes(view.page)) renderSearchResults();
    }
    if (job.state === "done" && job.kind === "build" && !modal.open) { cue(784); go("index"); }
    const message = jobMessage(job) + (job.data.workspaceWarning ? " · " + t("workspaceWarning") : "");
    announce(message,job.state === "failed" || job.data.modelIssue ? 8000 : 4800);
  } catch { /* Refresh the topic on the next poll. */ }
  finally { pollingTopics.delete(project); }
}
async function pollJobs() {
  if (!state?.project) return;
  const active = [...jobTopics].filter(id => id !== view.project);
  const start = topicPollCursor % Math.max(1,active.length);
  const batch = [...active.slice(start),...active.slice(0,start)].slice(0,5);
  topicPollCursor += batch.length;
  await Promise.all([view.project,...batch].map(pollTopic));
}
async function undo() {
  const label = state.decisions[0]?.noteOnly ? t("noteUndone") : t("undo");
  const saved = await api("undo",{});
  await load();
  if (modal.open) openJournal();
  announceSaved(saved,label);
}
function applyTheme() {
  document.documentElement.dataset.theme = view.theme;
  document.querySelector('meta[name="theme-color"]').content = view.theme === "dark" ? "#191c1b" : "#f4f3ef";
}
function theme() {
  view.theme = view.theme === "light" ? "dark" : "light";
  remember("theme",view.theme);
  applyTheme();
  renderTop();
  top.querySelector("[data-action=theme]")?.focus({preventScroll:true});
}
function moveHistory(step) {
  const panel = content.querySelector("#bucket-history");
  const scroller = panel?.querySelector(".history-scroller");
  if (!scroller) return;
  const horizontal = panel.classList.contains("horizontal");
  scroller.scrollBy(horizontal ? {left:step * 153,behavior:"smooth"} : {top:step * 91,behavior:"smooth"});
}
const actions = {
  settings:openSettings, theme, journal:openJournal, manual:openManual, find:() => openDiscovery(null), undo,
  add:button => {
    if (topicJobs(view.project).active) return announce(t("searchBusy"));
    button.disabled = true;
    return startJob("discover",{intent:"topic"}).finally(()=>{ if (!topicJobs(view.project).active) button.disabled=false; });
  },
  "cancel-search":async button => {
    button.disabled=true;
    try {
      await api("cancel-search",{job:Number(button.dataset.job)});
      await pollTopic(view.project);
    } finally { button.disabled=false; }
  },
  "new-project":openNewProject,
  "open-project":openProjectList,
  "welcome-language":() => {
    view.language = tr("en","ru");
    remember("language",view.language);
    render();
    top.querySelector("[data-action=welcome-language]").focus();
  },
  "delete-project":button => confirmDeleteProject(Number(button.dataset.deleteId)),
  "switch-project":button => switchProject(Number(button.dataset.project)),
  "choose-folder":async button => {
    const input = modal.querySelector("[name=parentFolder]");
    button.disabled = true;
    try {
      const result = await api("pick-folder",{parentFolder:input.value});
      if (result.folder && input.isConnected) input.value = result.folder;
    } finally { button.disabled = false; }
  },
  "open-folder":() => api("open-folder",{}),
  "save-export":async trigger => {
    trigger.disabled = true;
    try {
      if ((await api("save-export",{})).saved) announce(t("exportSaved"));
    } finally { trigger.disabled = false; }
  },
  "choose-cli":async trigger => {
    const panel = trigger.closest(".route-fields");
    const {provider} = getRoute(panel);
    trigger.disabled = true;
    try {
      const result = await api("choose-cli",{provider});
      if (result.chosen && panel.isConnected && getRoute(panel).provider === provider) await fetchModels(panel);
    } finally { trigger.disabled = false; }
  },
  "agent-login":async button => {
    button.disabled = true;
    try {
      await api("agent-login",{provider:button.dataset.provider});
      announce(t("loginStarted"),5500);
    } finally { button.disabled = false; }
  },
  close:() => modal.close(), "history-close":dismissHistory, "history-prev":() => moveHistory(-1), "history-next":() => moveHistory(1),
  paper:button => openPaper(button.dataset.id),
  "back-paper":button => openPaper(button.dataset.id,true),
  move:button => decide(button.dataset.id,button.dataset.status,modal.querySelector("[name=note]")?.value),
  send:button => {
    const p = papers().find(p => p.status === "inbox");
    if (p) return decide(p.id,button.dataset.status);
  },
  related:button => openDiscovery(button.dataset.id),
  "saved-source":button => openSavedSource(button.dataset.id,button.dataset.block,button.dataset.version), paste:button => openExcerpt(button.dataset.id,button.dataset.full==="1"),
  "source-page":button => openSavedSource(button.dataset.id,null,button.dataset.version,Number(button.dataset.offset),button),
  import:async button => { await startJob("import",{paper:button.dataset.id},true); modal.close(); },
  "graph-help":explainGraphs,
  "focus-concept":control=>{
    selectConcept(control.dataset.id);
    content.querySelector(".graph-node.selected")?.focus({preventScroll:true});
    content.querySelector(".map-toolbar")?.scrollIntoView({block:"start"});
  },
  "open-concept":button => go("index",button.dataset.id),
  "paper-node":button => selectPaper(button.dataset.id),
  "copy-term":copyTerm,
  "term-node":button => view.page === "index" ? go("index",button.dataset.id) : selectConcept(button.dataset.id),
  build:confirmReview,
  "verified-terms":openVerifiedTerms,
  "review-terms":openVerifiedTerms,
  models:button => fetchModels(modal.querySelector(`[data-role="${button.dataset.role}"]`)),
  answer:() => runSearch(true),
  retry:loadProject,
};
document.addEventListener("click", async event => {
  const next = event.target.closest(".jump.next");
  if (next && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey && state) {
    if (!counts("include")) {
      event.preventDefault();
      announce(tr("Сначала включите хотя бы одну статью.","Include at least one paper first."));
      return;
    }
    const review = next.hash === "#index";
    cue(review ? 659 : 523);
    if (review && needsReview() && !topicJobs(view.project).active) {
      event.preventDefault();
      confirmReview();
    }
  }
  const menu = top.querySelector(".topic-overflow[open]");
  if (menu && !menu.contains(event.target)) menu.open = false;
  const button = event.target.closest("[data-action]");
  if (!button || button.disabled || (!state && button.dataset.action !== "switch-project")) return;
  try { await actions[button.dataset.action]?.(button); }
  catch (error) { announce(error.message,6500); }
});
document.addEventListener("keydown", event => {
  const topic = event.target.closest('.topic-tab');
  const menu = top.querySelector(".topic-overflow[open]");
  if (event.key === "Escape" && menu && !modal.open) {
    menu.open = false;
    menu.querySelector("summary").focus();
    return;
  }
  if (topic && ["ArrowLeft","ArrowRight","Home","End"].includes(event.key)) {
    const tabs = [...topic.closest(".topic-scroll").querySelectorAll(".topic-tab")], index = tabs.indexOf(topic);
    const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 :
      (index + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
    event.preventDefault();
    const id = Number(tabs[next].dataset.project);
    switchProject(id).then(() => top.querySelector(`.topic-tab[data-project="${id}"]`)?.focus()).catch(error => announce(error.message));
    return;
  }
  if (event.key === "Escape" && !modal.open) dismissHistory();
  if (view.page !== "board" || modal.open || event.altKey || event.ctrlKey || event.metaKey ||
      event.target.closest("input,textarea,select,button,a,dialog")) return;
  const directions = {ArrowLeft:"left",ArrowRight:"right",ArrowUp:"up",ArrowDown:"down"};
  const direction = directions[event.key];
  const paper = papers().find(p => p.status === "inbox");
  if (direction && paper) {
    event.preventDefault();
    if (event.repeat || view.loading) return;
    if (!event.shiftKey && ["left","right"].includes(direction)) {
      content.querySelector('.top-card [data-step="'+(direction==="left"?"-1":"1")+'"]')?.click();
      return;
    }
    if (!event.shiftKey) return;
    decide(paper.id,buckets.find(b => b.direction === direction).status);
  }
});
document.querySelector("#skip").addEventListener("click", event => {
  event.preventDefault();
  content.focus();
  content.scrollIntoView({block:"start"});
});
window.addEventListener("hashchange", () => {
  // A hash-only deep link from Home needs the full project state.
  if (state && (state.project ? atHome() : !atHome() && state.projects.length)) return location.reload();
  const previous=view.page;
  readHash();
  render();
  if (state && counts("include") && ((previous==="board" && view.page==="library") || (previous==="library" && view.page==="index"))) {
    const motion=document.createElement("div");
    motion.className="stage-motion";
    motion.setAttribute("role","status");
    motion.textContent=view.page==="library"?tr("Строим граф публикаций","Mapping publications"):tr("Выделяем термины обзора","Mapping review terms");
    content.prepend(motion);
    const graph=content.querySelector("#network");
    if (graph && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
      graph.querySelectorAll(".node-dot").forEach((node,i)=>node.animate(
        [{opacity:0,transform:"scale(.2)"},{opacity:1,transform:"scale(1)"}],
        {duration:360,delay:Math.min(i*42,440),fill:"backwards",easing:"ease-out"}));
      graph.querySelectorAll(".graph-line").forEach(line=>line.animate(
        [{opacity:0},{opacity:1}],{duration:450,delay:260,fill:"backwards"}));
    }
    setTimeout(()=>motion.remove(),950);
  }
  window.scrollTo({top:0});
  content.focus({preventScroll:true});
});
applyTheme();
readHash();
content.textContent = t("loading");
loadProject().catch(error => {
  content.innerHTML = error.status === 401 ?
    `<p>${esc(t("signInFirst"))}</p><a class="btn primary" target="_top" href="/signin-with-chatgpt?returnTo=%2F">${esc(t("signIn"))}</a>` :
    `<p>${esc(t("appUnavailable"))} ${esc(error.message)}</p>${button(t("retry"),"refresh","retry")}`;
});
setInterval(pollJobs,1800);

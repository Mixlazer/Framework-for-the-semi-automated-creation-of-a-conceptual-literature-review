import assert from "node:assert/strict";
import {execFileSync,spawn} from "node:child_process";
import {once} from "node:events";
import {mkdir, mkdtemp, readFile, realpath, rename, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";

const require = createRequire(import.meta.url);
const {chromium} = require(process.env.REVIEW_PLAYWRIGHT || "playwright");
const root = fileURLToPath(new URL("../", import.meta.url));
const dir = await mkdtemp(join(tmpdir(),"review-browser-"));
const processServer = spawn(process.env.PYTHON || "python3", ["-m","review","--port","0","--data",join(dir,"review.sqlite")],
  {cwd:root, stdio:["ignore","pipe","pipe"]});
let browser;
try {
  const local = await new Promise((ok, reject) => {
    const timeout = setTimeout(() => reject(new Error("Server did not start")), 8000);
    processServer.once("error", reject);
    processServer.stderr.on("data", data => process.stderr.write(data));
    processServer.stdout.on("data", line => {
      const match = String(line).match(/http:\/\/127\.0\.0\.1:\d+/);
      if (match) { clearTimeout(timeout); ok(match[0]); }
    });
  });
  browser = await chromium.launch({executablePath:process.env.REVIEW_CHROME || undefined, args:["--no-sandbox"]});
  const page = await browser.newPage({viewport:{width:1440,height:940}});
  await page.route("**/api/publications?*",r=>r.fulfill({json:{}}));
  await page.route("**/api/figures?*",r=>r.fulfill({json:{figures:[]}}));
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.goto(local);
  await page.locator(".welcome").waitFor();
  assert.equal(await page.locator(".topic-tab").count(),0);
  assert.match(await page.locator(".welcome h1").textContent(),/обзор литературы/);
  await page.getByRole("button",{name:"English"}).click();
  await page.reload();
  await page.getByRole("button",{name:"New review"}).click();
  assert.equal(await page.locator("#project-form select[name=language]").inputValue(),"en");
  await page.keyboard.press("Escape");
  await page.getByRole("button",{name:"Русский"}).click();
  assert.deepEqual((await (await page.request.get(local+"/api/state")).json()).projects,[]);
  execFileSync(process.env.PYTHON || "python3",["-c",`import sys
from review.store import Store
store = Store(sys.argv[1])
with store.db() as db:
    store.seed(db)`,join(dir,"review.sqlite")],{cwd:root});
  await page.evaluate(()=>localStorage.setItem("review-project","1"));
  await page.reload();
  await page.locator(".welcome").waitFor();
  assert.equal(await page.locator(".topic-tab,.arena").count(),0);
  await page.locator('[data-action="open-project"]').click();
  await page.locator('.welcome-projects [data-project="1"]').click();
  await page.getByRole("heading",{name:"Очередь публикаций"}).waitFor();
  await page.locator("a.brand").click();
  await page.locator(".welcome").waitFor();
  await page.goto(local+"/#board");
  await page.locator(".arena").waitFor();
  await page.goto(local+"/?project=1#board");
  await page.getByRole("heading",{name:"Очередь публикаций"}).waitFor();
  const favicon=await page.locator('link[rel="icon"]').getAttribute("href");
  assert.equal((await page.request.get(local+favicon)).status(),200);
  assert.equal(await page.locator(".top-card").count(),1);
  assert.notEqual(await page.locator(".behind h2").textContent(),"");
  if (process.env.REVIEW_SCREEN_OUT) await page.screenshot({path:resolve(process.env.REVIEW_SCREEN_OUT,"board.png")});

  const story = page.locator(".top-card");
  await story.locator(".more").waitFor();
  const stock=()=>story.locator(".card-main").evaluate(el=>getComputedStyle(el).backgroundColor);
  const original=await stock();
  const preview=new Set(), article=await story.getAttribute("data-card");
  assert.equal(await story.locator(".story-meta span").textContent(),"Multi-agent systems");
  const previewCount=await story.locator(".frames i").count();
  assert.ok(previewCount>=1 && previewCount<=14);
  assert.match(await page.locator(".remaining").textContent(),/Осталось карточек/);
  for(let n=1;n<=previewCount;n++) {
    assert.equal(await story.getAttribute("data-card"),article);
    assert.equal(await story.locator(".slide-count").textContent(),n+" / "+previewCount);
    const line=await story.locator('.headline [aria-hidden=false]').textContent();
    assert.doesNotMatch(line,/Год публикации|Идентификатор/);
    preview.add(line);
    if (previewCount===1) break;
    await story.locator('[data-step="1"]').click();
  }
  assert.equal(preview.size,previewCount);
  if (previewCount>1) await story.locator('[data-step="-1"]').click();
  await page.locator("[data-action=theme]").click();
  assert.notEqual(await stock(),original);
  assert.equal(await story.locator(".slide-count").textContent(),previewCount+" / "+previewCount);
  if (process.env.REVIEW_SCREEN_OUT) await story.screenshot({path:resolve(process.env.REVIEW_SCREEN_OUT,"preview-dark.png")});
  await page.locator("[data-action=theme]").click();
  assert.equal(await stock(),original);
  async function simulateGuide(target) {
    await target.route("**/api/state?*",async route=>{
      const response=await route.fetch(), data=await response.json();
      const p=data.papers.find(p=>p.status==="inbox");
      if (p && data.project.id===1) p.guide=[1,"ready"];
      await route.fulfill({response,json:data});
    });
    await target.route(url=>url.pathname==="/api/card" && url.searchParams.get("project")==="1",route=>route.fulfill({json:{state:"ready",tag:"AI collaboration",
      slides:Array.from({length:14},(_,i)=>({ru:"Подпись исследования "+i,en:"Study caption "+i,
        quote:i===1?"A 48% vs B 82%":"Source "+i,diagram:i===1?"compare":"flow",chart:i===1,labels:{ru:["Начало","Шаг "+i],en:["Start","Step "+i]}}))}}));
  }
  const retry=await browser.newPage();
  await retry.route("**/api/state?*",async route=>{
    const data=await (await route.fetch()).json();
    data.capabilities.agentCards=true;
    data.project.settings.cards={provider:"codex"};
    data.papers.find(p=>p.status==="inbox").arxiv="1234.56789";
    await route.fulfill({json:data});
  });
  const sequence=Array.from({length:5},(_,i)=>({
    ru:i===1?"Оценка 28,4 BLEU, прирост более 2 BLEU.":"Слайд "+i,en:"Slide "+i,
    quote:i===1?"Score of 28.4 BLEU improved by over 2 BLEU.":"Source "+i,
    section:i===1?"result":"method",diagram:"flow",labels:{ru:["Вход","Выход"],en:["Input","Output"]},
    details:{ru:["Данные","Результат"],en:["Data","Result"]},
  }));
  sequence[2].ru="Описание способа измерения и условий сравнения. ".repeat(6).trim();
  sequence[3].figure=1;
  await retry.route("**/api/figures?*",r=>r.fulfill({json:{figures:[{
    number:1,url:"https://arxiv.org/html/1234.56789#F1",caption:"Source 3 <b>original</b>",
    images:["data:image/svg+xml;base64,"+Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="50"><rect width="100" height="50"/></svg>').toString("base64")]
  }]}}));
  const requests=[];
  await retry.route("**/api/card?*",route=>{
    if(route.request().method()==="GET") return route.fulfill({json:{state:"failed",slides:sequence.slice(0,2),error:"unmatched_quote"}});
    const {regenerate}=route.request().postDataJSON();
    requests.push(regenerate);
    return route.fulfill({json:{state:"ready",slides:sequence,regenerateError:regenerate?"quota":null}});
  });
  await retry.goto(local+"/?project=1#board");
  const articleCard=retry.locator(".top-card");
  await articleCard.locator(".guide-status").filter({hasText:"Проверено слайдов · 2"}).waitFor();
  await articleCard.locator(".card-foot [data-generate=card]").click();
  await articleCard.locator(".slide-count").getByText("1 / 5",{exact:true}).waitFor();
  await articleCard.locator(".frames button").nth(1).click();
  assert.equal(await articleCard.locator(".diagram").textContent(),"28,4 BLEU");
  assert.match(await articleCard.locator(".slide-context").innerText(),/Результат/);
  await articleCard.locator(".frames button").nth(3).click();
  await articleCard.locator(".original-art").click();
  await retry.locator(".paper-zoom img").waitFor();
  assert.equal(await retry.locator(".paper-zoom figcaption b").count(),0);
  assert.match(await retry.locator(".paper-zoom figcaption").innerText(),/Source 3 <b>/);
  await retry.keyboard.press("Escape");
  assert.equal(await articleCard.locator(".slide-count").textContent(),"4 / 5");
  const artBox=await articleCard.locator(".original-art").boundingBox();
  await retry.mouse.move(artBox.x+20,artBox.y+15);
  await retry.mouse.down();
  await retry.mouse.move(artBox.x+85,artBox.y+15,{steps:4});
  await retry.mouse.up();
  assert.equal(await articleCard.locator(".slide-count").textContent(),"3 / 5");
  assert.equal(await retry.locator(".paper-zoom").count(),0);
  assert.ok(await articleCard.locator(".original-art").isHidden());
  await articleCard.locator(".diagram.annotated small").first().waitFor();
  await articleCard.locator(".more").click();
  retry.once("dialog",dialog=>dialog.accept());
  await articleCard.locator("[data-generate=card]").click();
  await articleCard.locator(".guide-status").filter({hasText:"Сохранена прежняя серия"}).waitFor();
  assert.equal(await articleCard.locator(".slide-count").textContent(),"3 / 5");
  assert.deepEqual(requests,[false,true]);
  await retry.close();

  await simulateGuide(page);
  await page.reload();
  await story.locator(".diagram").getByText("Шаг 0",{exact:true}).waitFor({state:"attached"});
  await story.locator("[data-action=paper]").click();
  await page.locator(".saved-guide summary").click();
  await page.locator(".saved-guide .diagram").getByText("Шаг 0",{exact:true}).waitFor({state:"attached"});
  await page.keyboard.press("Escape");
  const frames=new Set(), captions=new Set();
  const controls=await story.locator(".card-foot").boundingBox();
  assert.equal(await story.locator(".story-meta span").textContent(),"AI collaboration");
  assert.equal(await story.locator(".frames i").count(),14);
  for(let n=1;n<=14;n++) {
    assert.equal(await story.locator(".slide-count").textContent(),n+" / 14");
    assert.ok(Math.abs((await story.locator(".card-foot").boundingBox()).y-controls.y)<1);
    assert.ok(await story.locator(".photo .diagram").isVisible());
    if (n===2 && process.env.REVIEW_SCREEN_OUT) await story.screenshot({path:resolve(process.env.REVIEW_SCREEN_OUT,"chart.png")});
    if (n===2) assert.deepEqual(await story.locator(".diagram b").allTextContents(),["48%","82%"]);
    frames.add(await story.locator(".diagram").textContent());
    captions.add(await story.locator('.headline [aria-hidden=false]').textContent());
    await story.locator('[data-step="1"]').click();
  }
  assert.equal(frames.size,14);
  assert.equal(captions.size,14);
  assert.equal(await story.locator(".slide-count").textContent(),"1 / 14");
  await page.keyboard.press("ArrowLeft");
  assert.equal(await story.locator(".slide-count").textContent(),"14 / 14");
  await page.keyboard.press("ArrowRight");
  assert.equal(await story.locator(".slide-count").textContent(),"1 / 14");
  assert.equal(await story.getAttribute("data-card"),article);
  await story.getByRole("button",{name:"Подробнее",exact:true}).click();
  assert.ok(await story.locator("#story-details").isVisible());
  assert.ok(await story.locator(".photo .diagram").isVisible());
  if (process.env.REVIEW_SCREEN_OUT) await story.screenshot({path:resolve(process.env.REVIEW_SCREEN_OUT,"card-more.png")});
  await story.getByRole("button",{name:"Свернуть",exact:true}).click();
  assert.ok(await story.locator("#story-details").isHidden());

  const zone = page.locator('.bucket[data-status="include"]');
  await zone.hover();
  await page.locator("#bucket-history.right:not([hidden])").waitFor();
  assert.equal(await zone.getAttribute("aria-expanded"),"true");
  await page.keyboard.press("Escape");

  await page.locator("#content").focus();
  await page.keyboard.press("ArrowRight");
  assert.equal(await story.getAttribute("data-card"),article);
  await story.locator('[data-action=paper]').click();
  await page.locator("#paper-form textarea").fill("Unsaved observation");
  await page.locator("#modal [data-action=saved-source]").first().click();
  await page.locator("#modal [data-action=back-paper]").click();
  assert.equal(await page.locator("#paper-form textarea").inputValue(),"Unsaved observation");
  await page.keyboard.press("Escape");
  const firstTitle = await page.locator(".top-card h2").textContent();
  const first = await page.locator(".top-card .card-main").boundingBox();
  assert.ok(first);
  await page.mouse.move(first.x + first.width * .42,first.y + first.height * .78);
  await page.mouse.down();
  await page.mouse.move(first.x + first.width * .42 + 175,first.y + first.height * .78,{steps:10});
  await page.waitForFunction(() => document.querySelector('.bucket[data-status="include"].active'));
  await page.mouse.up();
  await page.waitForFunction(title => document.querySelector(".top-card h2")?.textContent !== title,firstTitle);
  assert.equal((await zone.locator(".bucket-count").textContent()).trim(),"6");
  await zone.hover();
  await page.locator("#bucket-history").getByRole("button",{name:firstTitle,exact:true}).click();
  await page.getByRole("dialog").getByRole("button",{name:"Исключить",exact:true}).click();
  await page.waitForFunction(() => document.querySelector('.bucket[data-status="exclude"] .bucket-count').textContent === "1");
  await page.getByRole("button",{name:"Отменить решение",exact:true}).click();
  await page.waitForFunction(() => document.querySelector('.bucket[data-status="exclude"] .bucket-count').textContent === "0");
  assert.equal((await zone.locator(".bucket-count").textContent()).trim(),"6");

  await page.getByRole("button",{name:"Настройки",exact:true}).click();
  await page.locator('select[name="language"]').selectOption("en");
  assert.equal(await page.locator('fieldset[data-role="verify"] .provider option').count(),9);
  await page.getByRole("dialog").getByRole("button",{name:"Сохранить",exact:true}).click();
  await page.getByRole("heading",{name:"Publication queue"}).waitFor();
  assert.equal(await page.locator("html").getAttribute("lang"),"en");

  await story.locator(".diagram").getByText("Step 0",{exact:true}).waitFor({state:"attached"});
  assert.equal(await story.locator(".story-meta span").textContent(),"AI collaboration");
  assert.match(await story.locator('.headline [aria-hidden=false]').textContent(),/Study caption/);
  await story.getByRole("button",{name:"More",exact:true}).click();
  await story.getByRole("button",{name:"Less",exact:true}).click();
  if (process.env.REVIEW_SCREEN_OUT) await story.screenshot({path:resolve(process.env.REVIEW_SCREEN_OUT,"card-en.png")});
  const switchTheme = page.getByRole("switch",{name:"Switch theme"});
  const assertOutlines = async (target, selectors) => {
    for (const selector of selectors) {
      const border = await target.locator(selector).evaluate(element => {
        const {borderLeftWidth, borderLeftStyle, borderLeftColor} = getComputedStyle(element);
        return {width:borderLeftWidth, style:borderLeftStyle, color:borderLeftColor};
      });
      assert.equal(border.width,"1px",selector);
      assert.equal(border.style,"solid",selector);
      assert.notEqual(border.color,"rgba(0, 0, 0, 0)",selector);
    }
  };
  const boardOutlines = ['.bucket[data-direction="left"]','.bucket[data-direction="right"]',".arena .jump.next"];
  for (const [theme, background] of [["light","rgb(238, 237, 232)"],["dark","rgb(29, 32, 31)"]]) {
    assert.equal(await switchTheme.getAttribute("aria-checked"), String(theme === "dark"));
    assert.equal(await page.locator(".arena").evaluate(element=>getComputedStyle(element).backgroundColor),background);
    await assertOutlines(page, boardOutlines);
    await switchTheme.click();
  }

  await page.locator(".jump.next").click();
  await page.getByRole("heading",{name:"Publication graph",exact:true}).waitFor();
  await assertOutlines(page, [".jump.prev", ".jump.next"]);
  await page.locator(".jump.prev").click();
  await page.getByRole("heading",{name:"Publication queue"}).waitFor();
  await page.locator(".arena .jump.next").click();
  await page.getByRole("heading",{name:"Publication graph",exact:true}).waitFor();
  await page.locator('.graph-node[data-node="arxiv:2509.05396"] .node-dot').click();
  await page.locator("#paper-inspector").getByRole("heading",{name:/Talk Isn.t Always Cheap/i}).waitFor();
  assert.match(await page.locator("#paper-inspector a").getAttribute("href"),/arxiv\.org\/abs\/2509\.05396/);
  const oldBox = await page.locator("#network").getAttribute("viewBox");
  await page.getByRole("button",{name:"Zoom in",exact:true}).click();
  assert.notEqual(await page.locator("#network").getAttribute("viewBox"),oldBox);
  assert.ok(await page.locator(".graph-line:not(.related)[marker-end]").count());
  assert.ok(await page.locator(".graph-line.adjacent").count());
  async function checkBubbles(target) {
    const collisions = await target.locator(".publication-graph .node-dot").evaluateAll(dots=>{
      const circles = dots.map(dot=>{
        const {x,y,width,height} = dot.getBoundingClientRect();
        return {x:x+width/2,y:y+height/2,r:width/2};
      });
      return circles.some((a,i)=>circles.slice(i+1).some(b=>Math.hypot(a.x-b.x,a.y-b.y)<a.r+b.r));
    });
    assert.equal(collisions,false);
  }
  await checkBubbles(page);
  const selectedNode = page.locator(".publication-graph .graph-node.selected");
  assert.equal(await selectedNode.locator(".paper-author").textContent(),"Wynn");
  assert.equal(await selectedNode.locator(".paper-year").textContent(),"2025");
  assert.equal(await selectedNode.getAttribute("data-neighbors"),"4");
  await page.getByRole("button",{name:"Reading the review and maps"}).click();
  assert.equal(await page.locator("dialog .graph-guide section").count(),4);
  await page.getByRole("dialog").getByRole("button",{name:"Close",exact:true}).click();
  await page.getByRole("button",{name:"Reset zoom",exact:true}).click();
  if (process.env.REVIEW_SCREEN_OUT) await page.screenshot({path:resolve(process.env.REVIEW_SCREEN_OUT,"publications.png")});

  await page.locator(".jump.next").click();
  await page.getByRole("heading",{name:"Conceptual review",exact:true}).waitFor();
  await page.locator(".index-nav").getByRole("button",{name:"Error propagation",exact:true}).click();
  await page.locator(".index-main").getByRole("heading",{name:"Error propagation"}).waitFor();
  await page.evaluate(()=>Object.defineProperty(navigator,"clipboard",{value:{writeText:async value=>window.copied=value}}));
  await page.locator(".index-main [data-action=copy-term]").click();
  assert.equal(await page.evaluate(()=>window.copied),await page.locator(".index-main .term-text").innerText());
  await page.evaluate(()=>{
    window.pywebview={platform:"qtwebengine"};
    window.copied=null;
    document.execCommand=command=>command==="copy" && (window.selectionCopy=getSelection().toString());
  });
  await page.locator(".index-main [data-action=copy-term]").click();
  assert.equal(await page.evaluate(()=>window.copied),null);
  assert.equal(await page.evaluate(()=>window.selectionCopy.trim().replace(/\s+/g," ")),
    (await page.locator(".index-main .term-text").innerText()).trim().replace(/\s+/g," "));
  await page.evaluate(()=>{delete window.pywebview; delete document.execCommand;});
  assert.equal(await page.locator(".index-main .term-text p").first().evaluate(e=>getComputedStyle(e).userSelect),"text");
  await page.locator(".index-main").getByRole("button",{name:"Open saved source"}).first().click();
  await page.getByRole("dialog").getByRole("heading",{name:"Source text"}).waitFor();
  assert.ok(await page.locator(".source-block").count());
  await page.getByRole("dialog").getByRole("button",{name:"Close",exact:true}).click();
  const index = await page.request.get(local + "/api/export");
  assert.equal(index.ok(),true);
  assert.match(await index.text(),/## Error propagation/);
  await page.getByRole("searchbox",{name:"Search concepts and sources"}).fill("unanimously wrong");
  await page.getByRole("button",{name:"Search",exact:true}).click();
  await page.locator(".result-list button").first().waitFor();
  await page.getByRole("link",{name:"Open concept map"}).click();
  await page.getByRole("heading",{name:"Concept map",exact:true}).waitFor();
  await page.locator(".graph-node").first().waitFor();
  assert.equal(await page.locator(".jump.prev").count(),0);
  assert.equal(await page.locator(".back-to-review").getAttribute("href"),"#index");
  await page.locator(".map-index-link").click();
  await page.locator(".index-entry button").filter({hasText:"Error propagation"}).first().click();
  await page.locator("#concept-inspector .term-text").getByRole("heading",{name:"Error propagation",exact:true}).waitFor();
  await page.locator(".map-filter[data-layer=mentions]").click();
  assert.equal(await page.locator(".graph-line:not(.related)").count(),0);
  assert.ok(await page.locator(".graph-line.related").count());
  await page.locator(".map-filter[data-layer=all]").click();
  const typedState = (withRelation) => async route => {
    const response = await route.fetch();
    const data = await response.json();
    const [a,b] = data.review.concepts;
    a.detail = "A description grounded in the cited source.";
    a.nuance = "Interpret the finding only for this sample.";
    a.classId = "method";
    b.classId = "metric";
    a.evidence[0].id = "test-claim";
    data.review.edges = withRelation ? [{source:a.id,target:b.id,predicate:"measures",label:"measures",claims:["test-claim"]}] : [];
    data.review.origin = "model";
    data.review.stale = false;
    data.review.ontology = {
      types:[{id:"method",label:"Method"},{id:"metric",label:"Metric"}],
      signatures:withRelation ? [{predicate:"measures",label:"measures",domain:"method",range:"metric",support:1,confidence:1}] : [],
    };
    return route.fulfill({response,json:data});
  };
  const relatedState = typedState(true), unrelatedState = typedState(false);
  const warning = page.getByText("The graph has no verified typed relationships.",{exact:false});
  await page.route("**/api/state?*",relatedState);
  await page.reload();
  await page.locator(".ontology-panel summary").click();
  await page.getByText(/measures · Method → Metric/).waitFor();
  assert.equal(await warning.count(),0);
  await page.locator(".map-filter[data-layer=review]").click();
  await page.locator("#concept-inspector").getByText("Class · Method",{exact:true}).waitFor();
  assert.equal(await page.locator("#network.local-graph .graph-node").count(),2);
  assert.ok(await page.locator(".focus-caption").evaluate(e=>e.getBBox().width>e.nextElementSibling.getBBox().width));
  const termText = await page.locator("#concept-inspector .term-text").innerText();
  assert.match(termText,/How it works[\s\S]*grounded in the cited source/);
  assert.match(termText,/Distinctions and limits[\s\S]*only for this sample/);
  await page.evaluate(()=>{
    Object.defineProperty(navigator,"clipboard",{value:undefined});
    document.execCommand = () => false;
  });
  await page.locator("#concept-inspector [data-action=copy-term]").click();
  const selectedText = await page.evaluate(()=>getSelection().toString());
  assert.equal(selectedText.trim().replace(/\s+/g," "),termText.trim().replace(/\s+/g," "));
  await page.locator(".all-links").click();
  await page.locator("#network:not(.local-graph)").waitFor();
  assert.ok(await page.locator(".graph-node").count()>2);
  await page.locator(".all-links").click();
  await page.locator("#network.local-graph").waitFor();
  await page.locator("#concept-inspector details summary").first().click();
  await page.locator("#concept-inspector details .source-card").first().waitFor();
  if (process.env.REVIEW_SCREEN_OUT) await page.screenshot({path:resolve(process.env.REVIEW_SCREEN_OUT,"autoontic.png"),fullPage:true});
  await page.unroute("**/api/state?*",relatedState);
  await page.route("**/api/state?*",unrelatedState);
  await page.reload();
  await warning.waitFor();
  await page.locator(".top-tabs a[href='#index']").click();
  await warning.waitFor();
  if (process.env.REVIEW_SCREEN_OUT) await page.screenshot({path:resolve(process.env.REVIEW_SCREEN_OUT,"no-typed-relationships.png")});
  await page.unroute("**/api/state?*",unrelatedState);
  await page.goto(local + "/#knowledge");
  await page.reload();
  await switchTheme.click();
  assert.equal(await page.locator("html").getAttribute("data-theme"),"dark");
  if (process.env.REVIEW_SCREEN_OUT) await page.screenshot({path:resolve(process.env.REVIEW_SCREEN_OUT,"knowledge.png"),fullPage:true});
  await page.setViewportSize({width:390,height:844});
  await page.goto(local + "/#board");
  await page.getByRole("heading",{name:"Publication queue"}).waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await page.setViewportSize({width:1150,height:850});
  let submitted;
  let activeResearch;
  await page.route("**/api/catalog?*", route => {
    const provider = new URL(route.request().url()).searchParams.get("provider");
    const models = provider === "codex" ? ["codex-first","codex-second"] : ["fixture/model-v1"];
    return route.fulfill({json:{available:true,mode:"catalog",auth:"account",models,
      modelLabels:provider === "codex" ? {"codex-second":"Codex Research Model"} : {"fixture/model-v1":"Fixture Chat"},
      reasoningEfforts:provider === "codex" ? {"codex-second":["low","high"]} : {
        "fixture/model-v1":["low","high","max"],"fixture/other":["medium"],"fixture/no-variants":[]
      }}});
  });
  await page.getByRole("button",{name:"Settings",exact:true}).click();
  const searchRoute = page.locator('#settings-form fieldset[data-role="search"]');
  const cardsRoute = page.locator('#settings-form fieldset[data-role="cards"]');
  assert.equal(await cardsRoute.locator(".provider").inputValue(),"builtin");
  await cardsRoute.locator(".provider").selectOption("opencode");
  await cardsRoute.locator(".catalog-models").selectOption("fixture/model-v1");
  await cardsRoute.locator(".reasoning-effort").selectOption("max");
  await searchRoute.locator("select.provider").selectOption("codex");
  await searchRoute.locator("select.catalog-models").selectOption("codex-second");
  assert.equal(await searchRoute.locator("input.model").inputValue(),"codex-second");
  assert.deepEqual(await searchRoute.locator(".reasoning-effort option").evaluateAll(opts=>opts.map(o=>o.value)),["","low","high"]);
  await searchRoute.getByLabel("Reasoning effort").selectOption("high");
  await page.getByRole("dialog").getByRole("button",{name:"Save",exact:true}).click();
  await page.getByRole("button",{name:"Settings",exact:true}).click();
  assert.equal(await searchRoute.getByLabel("Reasoning effort").inputValue(),"high");
  assert.equal(await cardsRoute.locator("input.model").inputValue(),"fixture/model-v1#max");
  await page.getByRole("dialog").getByRole("button",{name:"Close",exact:true}).click();
  await page.locator(".board-toolbar").getByRole("button",{name:"Find papers"}).click();
  const lookup = page.locator("#discover-form");
  await lookup.getByText(/Up to three new matches/).waitFor();
  assert.equal(await lookup.locator(".provider").inputValue(),"opencode");
  assert.ok(await lookup.locator(".provider").isDisabled());
  await lookup.getByLabel("Paper title").fill("Attention Is All You Need");
  await lookup.locator(".catalog-models").selectOption("fixture/model-v1");
  const focused=[];
  await page.route("**/api/jobs?*", route=>{
    if(route.request().method()==="POST"){
      const request=route.request().postDataJSON();
      focused.push(request);
      return route.fulfill({json:{id:focused.length+100}});
    }
    return route.fulfill({json:focused.length?[{id:focused.length+100,kind:"discover",state:"done",
      data:{intent:focused.at(-1).intent,added:0}}]:[]});
  });
  await lookup.getByRole("button",{name:"Start search"}).click();
  await lookup.waitFor({state:"hidden"});
  const addPapers=page.locator('.board-toolbar [data-action="add"]');
  await addPapers.click();
  await page.locator('#toast').getByText(/No new matches/).waitFor();
  await page.waitForFunction(()=>!document.querySelector('.board-toolbar [data-action="add"]').disabled);
  assert.deepEqual(focused.map(r=>r.intent),["title","topic"]);
  assert.equal(focused[0].query,"Attention Is All You Need");
  assert.equal(focused[0].openCode.model,"fixture/model-v1");
  assert.equal(focused[1].query,undefined);
  await page.unroute("**/api/jobs?*");
  await page.route("**/api/jobs?*", route => {
    if(route.request().method() !== "POST") {
      const project=Number(new URL(route.request().url()).searchParams.get("project"));
      return project === submitted?.project ? route.fulfill({json:[activeResearch]}) : route.continue();
    }
    submitted=route.request().postDataJSON();
    activeResearch={id:99,kind:submitted.kind,state:"running",data:{stage:"plan",progress:5,stages:["plan"]}};
    return route.fulfill({json:{id:99}});
  });
  await page.getByRole("button",{name:"New review",exact:true}).click();
  const projectForm=page.locator("#project-form");
  await projectForm.locator('[name="title"]').fill("Open diffusion models");
  await projectForm.locator('[name="question"]').fill("How are diffusion models evaluated?");
  assert.equal(await projectForm.locator('[name="parentFolder"]').inputValue(),"");
  const parentFolder = join(dir,"Review workspaces");
  await mkdir(parentFolder);
  await projectForm.locator('[name="parentFolder"]').fill(parentFolder);
  const newSearch=projectForm.locator('fieldset[data-role="search"]');
  const newCards=projectForm.locator('fieldset[data-role="cards"]');
  assert.equal(await newCards.locator(".provider").inputValue(),"builtin");
  await newSearch.locator("select.provider").selectOption("opencode");
  await newSearch.locator('datalist option[value="fixture/model-v1"]').waitFor({state:"attached"});
  const variant = newSearch.getByLabel("Reasoning effort");
  assert.ok(await variant.isDisabled());
  await newSearch.locator("select.catalog-models").selectOption("fixture/model-v1");
  assert.deepEqual(await variant.locator("option").evaluateAll(opts=>opts.map(o=>o.value)),["","low","high","max"]);
  await variant.selectOption("max");
  assert.equal(await newSearch.locator("input.model").inputValue(),"fixture/model-v1#max");
  await newSearch.locator("input.model").fill("fixture/no-variants");
  assert.ok(await variant.isDisabled());
  await newSearch.locator("input.model").fill("fixture/other");
  await variant.selectOption("medium");
  await newSearch.locator("select.catalog-models").selectOption("fixture/model-v1");
  assert.equal(await variant.inputValue(),"");
  assert.equal(await newSearch.locator("input.model").inputValue(),"fixture/model-v1");
  await variant.selectOption("low");
  assert.equal(await newSearch.locator("input.model").inputValue(),"fixture/model-v1#low");
  await newSearch.locator("input.model").fill("fixture/model-v1#custom-1");
  assert.equal(await variant.inputValue(),"custom-1");
  await variant.selectOption("");
  assert.equal(await newSearch.locator("input.model").inputValue(),"fixture/model-v1");
  await variant.selectOption("high");
  assert.equal(await newSearch.locator("select.catalog-models").inputValue(),"fixture/model-v1");
  await newSearch.getByText("OpenCode variant · #high",{exact:true}).waitFor();
  // The account check can take seconds. A user can select the cached entry immediately.
  let finishRefresh;
  const refreshGate=new Promise(resolve=>{finishRefresh=resolve;});
  await page.route(url=>url.pathname==="/api/catalog" && url.searchParams.get("role")==="cards" &&
    url.searchParams.get("provider")==="codex" && !url.searchParams.has("cached"),async r=>{
      await refreshGate;
      await r.fulfill({json:{available:true,mode:"catalog",auth:"account",models:[]}});
    });
  await newCards.locator(".provider").selectOption("codex");
  await newCards.locator(".catalog-models").selectOption("codex-second");
  await newCards.locator(".reasoning-effort").selectOption("low");
  assert.equal(await newCards.locator(".catalog-models option:checked").textContent(),"Codex Research Model");
  finishRefresh();
  await newCards.locator(".catalog-state").getByText(/Showing cached Codex models/).waitFor();
  assert.equal(await newCards.locator(".catalog-models").inputValue(),"codex-second");
  assert.equal(await newCards.locator(".reasoning-effort").inputValue(),"low");
  await page.getByRole("button",{name:"Create and start research"}).click();
  await page.locator('[data-search="center"] .research-motion h2').getByText("Planning queries",{exact:true}).waitFor();
  const arriving=await page.request.post(local+"/api/papers",{headers:{"X-Review-Request":"1"},
    data:{project:2,identifier:"https://example.test/arrival",title:"An arriving publication"}});
  assert.ok(arriving.ok());
  activeResearch={...activeResearch,data:{stage:"agentSearch",progress:45,added:1,activity:"diffusion benchmarks",source:"arXiv",checked:1,total:2,stages:["plan","agentSearch"]}};
  await page.locator('[data-search="dock"] .top-card .headline').getByText("An arriving publication",{exact:true}).waitFor();
  await page.locator(".research-motion .research-detail").getByText(/diffusion benchmarks.*arXiv/).waitFor();
  await page.locator("#content").focus();
  // The external bucket launches a real model search. Keep this layout fixture offline.
  await page.keyboard.press("Shift+ArrowDown");
  await page.locator('[data-search="center"] .research-motion h2').getByText("Agent searches papers",{exact:true}).waitFor();
  await page.waitForFunction(() => localStorage.getItem("review-project")==="2");
  assert.equal(submitted.kind,"research");
  assert.equal(submitted.project,2);
  const added=await (await page.request.get(local+"/api/state?project=2")).json();
  assert.equal(added.project.settings.search.provider,"opencode");
  assert.equal(added.project.settings.cards.model,"codex-second");
  assert.equal(added.project.settings.cards.reasoningEffort,"low");
  assert.equal(added.project.settings.verify.model,"fixture/model-v1#high");
  assert.equal(added.project.settings.search.modelLabel,"Fixture Chat · high");
  assert.equal(added.project.question,"How are diffusion models evaluated?");
  const workspace = join(parentFolder,"Open diffusion models");
  assert.equal(await realpath(added.project.workspace),await realpath(workspace));
  assert.match(await readFile(join(workspace,"index.md"),"utf8"),/Open diffusion models/);
  assert.equal(JSON.parse(await readFile(join(workspace,"project.json"),"utf8")).search.model,"fixture/model-v1#high");
  for (let index=0; index<9; index++) {
    const created=await page.request.post(local+"/api/projects",{headers:{"X-Review-Request":"1"},
      data:{title:`Independent research topic ${index}`,language:"en",parentFolder}});
    assert.ok(created.ok());
  }
  await page.reload();
  await page.locator('[data-search="center"] .research-motion h2').waitFor();
  const overflow=page.locator(".topic-overflow");
  await overflow.locator("summary").click();
  await overflow.getByRole("button",{name:"Independent research topic 8",exact:true}).click();
  await page.getByRole("tab",{name:"Independent research topic 8"}).waitFor();
  assert.equal(await page.getByRole("tab",{name:"Open diffusion models"}).getAttribute("data-busy"),"true");
  await page.getByRole("tab",{name:"Open diffusion models"}).click();
  await page.locator('[data-search="center"] .research-motion h2').waitFor();
  activeResearch={...activeResearch,state:"done",data:{added:1,progress:100,warnings:["Crossref: HTTP 429"]}};
  await page.locator("#toast").getByText("Added 1 · Catalogs temporarily rate-limited · Crossref",{exact:true}).waitFor();
  await page.locator(".top-tabs").getByRole("link",{name:"Publications",exact:true}).click();
  await page.locator(".graph-empty").waitFor();
  assert.equal(await page.locator(".graph-node").count(),0);
  await page.getByRole("tab",{name:"Independent research topic 8"}).click();
  await page.locator(".graph-empty").waitFor();
  assert.equal(await page.locator(".graph-node").count(),0);
  assert.equal(new URL(page.url()).searchParams.get("project"),"11");
  await page.getByRole("tab",{name:"Open diffusion models"}).click();
  await page.locator(".graph-empty").waitFor();
  assert.equal(await page.locator(".graph-node").count(),0);
  await page.reload();
  await page.locator(".graph-empty").waitFor();
  assert.equal(await page.locator(".graph-node").count(),0);
  assert.deepEqual(errors,[]);

  const mobile = await browser.newContext({viewport:{width:320,height:740},isMobile:true,hasTouch:true,deviceScaleFactor:2});
  const phone = await mobile.newPage();
  const mobileErrors = [];
  phone.on("pageerror",error=>mobileErrors.push(error.message));
  await simulateGuide(phone);
  await phone.goto(local+"/?project=1");
  await phone.locator('.diagram').getByText('Step 0',{exact:true}).waitFor({state:"attached"});
  await phone.getByRole("heading",{name:"Publication queue"}).waitFor();
  const fits = () => phone.evaluate(() => ({
    outer:document.documentElement.scrollWidth,
    viewport:window.innerWidth,
  }));
  let dimensions=await fits();
  assert.ok(dimensions.outer<=dimensions.viewport);
  for (const width of [390,420,320]) {
    await phone.setViewportSize({width,height:740});
    assert.ok(await phone.evaluate(()=>{
      const box=selector=>document.querySelector(selector).getBoundingClientRect();
      const bottom=Math.max(...["left","right","up"].map(dir=>box(`.bucket[data-direction="${dir}"]`).bottom));
      return box(".jump.next").bottom<=box("#search-hint").top &&
        box("#search-hint").bottom<=box('.bucket[data-direction="up"]').top &&
        bottom<box(".remaining").top && document.documentElement.scrollWidth<=window.innerWidth;
    }),`Overlapping search controls at ${width}px`);
  }
  await assertOutlines(phone, boardOutlines);
  const hits = await phone.locator(".arena .jump.next").evaluate(element => {
    const {x,y,width,height} = element.getBoundingClientRect();
    return width >= 44 && height >= 44 && element.contains(document.elementFromPoint(x+width/2,y+height/2));
  });
  assert.equal(hits,true);
  const oldMobile=await phone.locator(".top-card h2").textContent();
  const touchBox=await phone.locator(".top-card h2").boundingBox();
  const touch = await mobile.newCDPSession(phone);
  const imageBox=await phone.locator(".top-card .photo").boundingBox();
  const swipeX=Math.round(imageBox.x+imageBox.width*.7), swipeY=Math.round(imageBox.y+imageBox.height*.5);
  await touch.send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[{x:swipeX,y:swipeY}]});
  await touch.send("Input.dispatchTouchEvent",{type:"touchMove",touchPoints:[{x:swipeX-80,y:swipeY}]});
  await touch.send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
  await phone.locator(".slide-count").getByText("2 / 14").waitFor();
  assert.equal(await phone.locator(".top-card h2").textContent(),oldMobile);
  if (process.env.REVIEW_SCREEN_OUT) await phone.screenshot({path:resolve(process.env.REVIEW_SCREEN_OUT,"cards-mobile.png"),fullPage:true});
  await phone.locator('[data-step="-1"]').tap();
  const x = Math.round(touchBox.x+touchBox.width*.5), y = Math.round(touchBox.y+touchBox.height*.5);
  await touch.send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[{x,y}]});
  for (const dx of [13,34,69]) {
    await touch.send("Input.dispatchTouchEvent",{type:"touchMove",touchPoints:[{x:x+dx,y}]});
  }
  await touch.send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
  await phone.waitForFunction(title=>document.querySelector(".top-card h2")?.textContent!==title,oldMobile);
  const decision = phone.locator('.mobile-decisions [data-status="later"]');
  assert.ok((await decision.boundingBox()).height>=44);
  await decision.scrollIntoViewIfNeeded();
  await decision.tap();
  await phone.waitForFunction(()=>document.querySelector('.bucket[data-status="later"] .bucket-count').textContent!=="0");
  await phone.getByRole("button",{name:"Settings",exact:true}).tap();
  await phone.getByRole("dialog").waitFor();
  await phone.getByRole("dialog").getByRole("button",{name:"Close",exact:true}).tap();
  await phone.getByRole("link",{name:"Publications",exact:true}).last().tap();
  await phone.getByRole("heading",{name:"Publication graph"}).waitFor();
  await phone.evaluate(()=>window.scrollTo(0,0));
  const canvas=await phone.locator("#network").boundingBox();
  const startX=Math.round(canvas.x+12), startY=Math.round(canvas.y+canvas.height*.65);
  const unpanned=await phone.locator("#network").getAttribute("viewBox");
  await touch.send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[{x:startX,y:startY}]});
  for (const distance of [25,75,150]) {
    await touch.send("Input.dispatchTouchEvent",{type:"touchMove",touchPoints:[{x:startX,y:startY-distance}]});
  }
  await touch.send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
  await phone.waitForFunction(()=>window.scrollY>0);
  assert.equal(await phone.locator("#network").getAttribute("viewBox"),unpanned);
  assert.ok(await phone.locator("#network.touch-input").count());
  await phone.getByRole("button",{name:"Drag graph"}).tap();
  assert.equal(await phone.getByRole("button",{name:"Drag graph"}).getAttribute("aria-pressed"),"true");
  await phone.getByRole("button",{name:"Zoom in",exact:true}).tap();
  dimensions=await fits();
  assert.ok(dimensions.outer<=dimensions.viewport);
  await phone.getByRole("link",{name:"Review",exact:true}).last().tap();
  await phone.getByRole("heading",{name:"Conceptual review"}).waitFor();
  await phone.getByRole("link",{name:"Open concept map"}).tap();
  await phone.getByRole("heading",{name:"Concept map",exact:true}).waitFor();
  await phone.getByRole("searchbox",{name:"Search concepts and sources"}).fill("unanimously wrong");
  await phone.getByRole("button",{name:"Search",exact:true}).tap();
  await phone.locator(".result-list button").first().waitFor();
  dimensions=await fits();
  assert.ok(dimensions.outer<=dimensions.viewport);
  await phone.getByRole("button",{name:"Co-occurrences",exact:true}).tap();
  await phone.getByRole("heading",{name:"Concept map",exact:true}).waitFor();
  await phone.getByRole("combobox",{name:"Choose a term"}).waitFor();
  dimensions=await fits();
  assert.ok(dimensions.outer<=dimensions.viewport);
  assert.deepEqual(mobileErrors,[]);
  await mobile.close();

  const editor=await browser.newPage({viewport:{width:1366,height:900}});
  const post=async(path,data)=>{
    const response=await editor.request.post(`${local}/api/${path}`,{headers:{"X-Review-Request":"1"},data:{project:2,...data}});
    assert.ok(response.ok(),await response.text());
    return response.json();
  };
  const arrivingId=(await arriving.json()).id;
  await post("decision",{paper:arrivingId,status:"inbox",note:""});
  await post("source",{paper:arrivingId,url:"https://example.test/arrival",
    text:Array.from({length:20},(_,i)=>`Test passage ${i+1}`).join("\n\n")});
  await editor.route("**/api/state?*",async route=>{
    const response=await route.fetch(), data=await response.json();
    data.capabilities.cardPhotos=true;
    data.capabilities.agentCards=false;
    await route.fulfill({response,json:data});
  });
  const slides=Array.from({length:14},(_,i)=>`Verified caption ${i+1}.`);
  await editor.route("**/api/slides?*",route=>route.fulfill({json:{slides,tag:"Paper analysis"}}));
  const image=await editor.evaluate(()=>{
    const canvas=document.createElement("canvas");
    canvas.width=1536; canvas.height=1024;
    return canvas.toDataURL("image/webp").split(",")[1];
  });
  await editor.route("**/api/photos?*",route=>{
    assert.deepEqual(route.request().postDataJSON().slides,slides);
    return route.fulfill({json:{image}});
  });
  await editor.goto(`${local}/?project=2#board`);
  await editor.locator(".more").click();
  await editor.locator('[data-generate="slides"]').click();
  await editor.locator('.headline [aria-hidden=false]').getByText(slides[0],{exact:true}).waitFor();
  editor.once("dialog",dialog=>dialog.accept());
  await editor.locator('[data-generate="photos"]').click();
  await editor.locator('.photo img[src^="data:"]').waitFor();
  await editor.locator('[data-generate="photos"]:enabled').waitFor();
  await editor.locator('[data-step="-1"]').click();
  assert.equal(await editor.locator(".slide-count").textContent(),"14 / 14");
  assert.equal(await editor.locator(".photo img").evaluate(img=>img.style.transform),"translate(-25%, -75%)");
  await editor.reload();
  await editor.locator('.headline [aria-hidden=false]').getByText(slides[0],{exact:true}).waitFor();
  await editor.locator('.photo img[src^="data:"]').waitFor();
  assert.equal(await editor.locator(".story-meta span").textContent(),"Paper analysis");
  await editor.unroute("**/api/state?*");
  await editor.locator(".top-card [data-action=paper]").click();
  await editor.getByRole("button",{name:"Open saved source"}).click();
  await editor.getByRole("button",{name:"Next blocks"}).click();
  await editor.getByText("Test passage 20",{exact:true}).waitFor();
  assert.equal(await editor.getByText("Test passage 1",{exact:true}).count(),0);
  await editor.getByRole("button",{name:"Previous blocks"}).click();
  await editor.getByText("Test passage 1",{exact:true}).waitFor();
  await editor.getByRole("dialog").getByRole("button",{name:"Back",exact:true}).click();
  const missing=workspace+"-missing";
  await rename(workspace,missing);
  try {
    await editor.getByRole("textbox",{name:"Editorial note"}).fill("A new note");
    await editor.getByRole("dialog").getByRole("button",{name:"Save",exact:true}).click();
    await editor.locator("#toast").getByText(/Could not refresh the files/).waitFor();
  } finally { await rename(missing,workspace); }
  await editor.getByRole("button",{name:"Journal",exact:true}).click();
  await editor.getByText("Note edited",{exact:true}).waitFor();
  await editor.getByRole("dialog").getByRole("button",{name:"Undo note edit"}).click();
  await editor.getByRole("dialog").getByRole("button",{name:"Close"}).click();

  await post("decision",{paper:arrivingId,status:"include"});
  for (let i=0;i<125;i++) {
    const {id}=await post("papers",{identifier:"https://example.test/item-"+i,title:"Benchmark entry "+i});
    await post("decision",{paper:id,status:"include"});
  }
  await editor.reload();
  await editor.locator('.top-tabs a[href="#library"]').click();
  await editor.getByText("Shown on the graph 125 / 126").waitFor();
  await checkBubbles(editor);
  const listLast=editor.locator("#paper-list button").last();
  const selected=await listLast.getAttribute("data-id");
  assert.equal(await editor.locator(`.graph-node[data-node="${selected}"]`).count(),0);
  await listLast.click();
  await editor.locator(`.graph-node.selected[data-node="${selected}"]`).waitFor();
  assert.ok(await editor.locator(".node-label:visible").count()<5);
  await editor.locator("#paper-query").fill("Benchmark entry 124");
  await editor.waitForFunction(()=>document.querySelectorAll(".graph-node").length===1);
  const builds=[];
  let buildData={stage:"import",progress:5,checked:4,total:126,activity:"Benchmark entry 124"};
  await editor.route("**/api/jobs?*",route=>{
    if (route.request().method()==="POST") {
      builds.push(route.request().postDataJSON());
      return route.fulfill({json:{id:99}});
    }
    return route.fulfill({json:builds.length?[{id:99,kind:"build",state:"running",
      data:buildData}]:[]});
  });
  await editor.locator(".jump.next").click();
  await editor.locator("#review-form").getByText(/126 papers/).waitFor();
  assert.equal(builds.length,0);
  await editor.locator("#review-form [type=submit]").click();
  await editor.locator(".review-busy:visible").waitFor();
  assert.deepEqual(builds,[{kind:"build",project:2}]);
  assert.equal(await editor.locator("#job").isVisible(),false);
  await editor.locator(".review-busy").getByText("Benchmark entry 124").waitFor();
  assert.match(await editor.locator(".review-busy h2").textContent(),/4 \/ 126/);
  assert.equal(await editor.locator(".review-empty").isVisible(),false);
  buildData={stage:"extract",checked:3,total:24,active:6,elapsed:72,activity:"Paper 1",progress:13};
  await editor.locator(".review-busy h2").filter({hasText:/Parts read 3 \/ 24 · In progress 6 · 1:12/}).waitFor();
  buildData={...buildData,stage:"synthesize",verifiedTerms:62};
  await editor.route("**/api/verified-terms?*",route=>route.fulfill({json:{
    language:"en",concepts:[],termIndex:{Memory:["a"],Throughput:["b"],...Object.fromEntries(Array.from({length:60},(_,i)=>["Topic "+i,["a"]]))},
    supporting:["a","b"].map((id,i)=>({id,paper:selected,quote:"Original text "+i,claim:"Verified claim "+i,kind:"fulltext"}))
  }}));
  await editor.locator("[data-action=verified-terms]").click();
  const termsDialog=editor.getByRole("dialog");
  await termsDialog.getByRole("searchbox",{name:"Search terms"}).waitFor();
  assert.equal(await termsDialog.locator("summary").count(),60);
  await termsDialog.getByRole("button",{name:/Show more/}).click();
  assert.equal(await termsDialog.locator("summary").count(),62);
  await termsDialog.getByRole("searchbox").fill("through");
  await termsDialog.locator("summary").click();
  await termsDialog.locator("blockquote").filter({hasText:/^Original text 1$/}).waitFor();
  assert.doesNotMatch(await termsDialog.innerText(),/Memory/);
  await editor.keyboard.press("Escape");
  await editor.unroute("**/api/jobs?*");
  await editor.goto(`${local}/?project=1#board`);
  await editor.getByRole("button",{name:"Settings",exact:true}).click();
  await editor.getByRole("checkbox",{name:"Interface sounds"}).uncheck();
  await editor.locator('select[name="language"]').selectOption("ru");
  await editor.getByRole("dialog").getByRole("button",{name:"Save",exact:true}).click();
  await editor.waitForFunction(()=>localStorage.getItem("review-sound")==="off");
  await editor.getByRole("button",{name:/Добавить вручную/}).click();
  await editor.locator('[name="identifier"]').fill("invalid publication identifier");
  await editor.locator('[name="title"]').fill("Invalid citation");
  await editor.getByRole("dialog").getByRole("button",{name:"Добавить статью",exact:true}).click();
  await editor.getByRole("alert").filter({hasText:/Введите arXiv ID или DOI/}).waitFor();

  const {id:termProject}=await post("projects",{language:"en",title:"Selection term graph"});
  const firstTermPaper=await post("papers",{project:termProject,identifier:"https://example.test/filter-design",
    title:"Cuckoo filter design",abstract:"A Cuckoo filter is a probabilistic data structure. The Cuckoo filter supports deletions."});
  await post("papers",{project:termProject,identifier:"https://example.test/filter-benchmark",
    title:"Cuckoo filters and load balancing",abstract:"Cuckoo filters were tested under load balancing. The benchmark evaluated memory usage."});
  const externalTermPaper=await post("papers",{project:termProject,identifier:"https://example.test/external-paper",
    title:"Spectral clustering",abstract:"Spectral clustering partitions the graph."});
  await post("decision",{project:termProject,paper:externalTermPaper.id,status:"external",note:"Background"});
  await editor.goto(`${local}/?project=${termProject}#board`);
  assert.equal(await editor.locator('a[href="#terms"]').count(),0);
  await editor.locator('.top-tabs a[href="#library"]').click();
  await editor.locator(".graph-empty").waitFor();
  await editor.locator('.top-tabs a[href="#index"]').click();
  await editor.locator('a[href="#terms"]').click();
  await editor.getByText("Include publications during triage to see their terms here.").waitFor();
  assert.equal(await editor.locator(".graph-node").count(),0);

  const includeNext=async()=>{
    await editor.locator('.top-tabs a[href="#board"]').click();
    const response=editor.waitForResponse(r=>r.url().includes("/api/decision")&&r.request().method()==="POST");
    await editor.locator(".top-card [data-action=paper]").click();
    await editor.getByRole("dialog").getByRole("button",{name:"Include",exact:true}).click();
    assert.ok((await response).ok());
    await editor.locator("#toast").getByText("Include",{exact:true}).waitFor();
    await editor.locator(".arena .jump.next").click();
    await editor.locator(".graph-node").first().waitFor();
    assert.equal(await editor.locator('.graph-node:not([data-status="include"])').count(),0);
    await editor.locator(".jump.next").click();
    await editor.locator('a[href="#terms"]').click();
  };
  await includeNext();
  const term=editor.getByRole("button",{name:/^cuckoo filters?$/i});
  const inspector=editor.locator("#selection-term-inspector");
  await term.press("Enter");
  await inspector.getByRole("button",{name:"Cuckoo filter design"}).waitFor();
  await inspector.getByText("A Cuckoo filter is a probabilistic data structure.",{exact:true}).waitFor();
  assert.equal(await inspector.getByRole("button",{name:"Cuckoo filters and load balancing"}).count(),0);
  assert.equal(await editor.getByRole("button",{name:"Spectral clustering",exact:true}).count(),0);
  await includeNext();
  await term.press("Enter");
  await inspector.getByRole("button",{name:"Cuckoo filters and load balancing"}).waitFor();
  assert.match(await editor.getByRole("combobox",{name:"Choose a term"}).locator("option:checked").innerText(),/\(2\)$/);
  await inspector.getByRole("button",{name:"Cuckoo filter design"}).click();
  await editor.getByRole("dialog").getByRole("button",{name:"Exclude",exact:true}).click();
  await inspector.getByRole("button",{name:"Cuckoo filter design"}).waitFor({state:"hidden"});
  await inspector.getByRole("button",{name:"Cuckoo filters and load balancing"}).waitFor();
  const surviving=(await (await editor.request.get(`${local}/api/state?project=${termProject}`)).json()).papers;
  assert.equal(surviving.find(p=>p.id===firstTermPaper.id).status,"exclude");
  assert.ok(await editor.locator(".graph-line.related").count());
  await editor.locator('.top-tabs a[href="#board"]').click();
  await editor.getByRole("button",{name:"Undo decision",exact:true}).click();
  await editor.locator(".included-size").getByText("2",{exact:true}).waitFor();
  await editor.locator(".arena .jump.next").click();
  await editor.locator(".graph-line.related").first().waitFor();
  assert.equal(await editor.locator(".graph-node").count(),2);
  await editor.locator(".jump.next").click();
  await editor.locator('a[href="#terms"]').click();
  await inspector.getByRole("button",{name:"Cuckoo filter design"}).waitFor();
  await inspector.getByRole("button",{name:"Cuckoo filters and load balancing"}).waitFor();
  if (process.env.REVIEW_SCREEN_OUT) await editor.screenshot({path:resolve(process.env.REVIEW_SCREEN_OUT,"selection-terms.png"),fullPage:true});
  await editor.close();

  const tabs=await browser.newPage();
  await tabs.goto(local+"/?project=11#board");
  const close=tabs.locator('.topic-tab + .topic-close[data-delete-id="11"]');
  await close.click();
  const confirm=tabs.locator("#delete-project-form");
  assert.match(await confirm.innerText(),/Independent research topic 8/);
  await tabs.keyboard.press("Escape");
  await close.click();
  await confirm.locator('[type="submit"]').click();
  await tabs.locator('.topic-tab[data-project="12"][aria-selected="true"]').waitFor();
  assert.equal(await close.count(),0);
  assert.ok(await realpath(join(parentFolder,"Independent research topic 8","project.json")));
  await tabs.locator('.topic-tab + .topic-close[data-delete-id="10"]').click();
  await confirm.locator('[type="submit"]').click();
  await tabs.locator('.topic-tab[data-project="10"]').waitFor({state:"detached"});
  assert.equal(await tabs.locator('.topic-tab[aria-selected="true"]').getAttribute("data-project"),"12");
  await tabs.close();
  console.log("Desktop and 320px touch browser workflows passed");
} finally {
  if (browser) await browser.close();
  processServer.kill();
  if (processServer.exitCode === null && processServer.signalCode === null) await once(processServer,"exit");
  await rm(dir,{recursive:true,force:true,maxRetries:5});
}

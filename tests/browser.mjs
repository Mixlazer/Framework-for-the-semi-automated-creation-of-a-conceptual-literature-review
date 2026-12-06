import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {mkdir, mkdtemp, readFile, realpath, rm} from "node:fs/promises";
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
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.goto(local);
  await page.getByRole("heading",{name:"Очередь публикаций"}).waitFor();
  assert.equal(await page.locator(".top-card").count(),1);
  assert.notEqual(await page.locator(".behind h2").textContent(),"");
  if (process.env.REVIEW_SCREEN_OUT) await page.screenshot({path:resolve(process.env.REVIEW_SCREEN_OUT,"board.png")});

  const zone = page.locator('.bucket[data-status="include"]');
  await zone.hover();
  await page.locator("#bucket-history.right:not([hidden])").waitFor();
  assert.equal(await zone.getAttribute("aria-expanded"),"true");
  await page.keyboard.press("Escape");

  const firstTitle = await page.locator(".top-card h2").textContent();
  const first = await page.locator(".top-card .card-main").boundingBox();
  assert.ok(first);
  await page.mouse.move(first.x + first.width * .42,first.y + first.height * .45);
  await page.mouse.down();
  await page.mouse.move(first.x + first.width * .42 + 175,first.y + first.height * .45,{steps:10});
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
  assert.ok(await page.locator(".graph-line:not(.related)").count());
  await page.getByRole("button",{name:"Reset zoom",exact:true}).click();
  if (process.env.REVIEW_SCREEN_OUT) await page.screenshot({path:resolve(process.env.REVIEW_SCREEN_OUT,"publications.png")});

  await page.locator(".jump.next").click();
  await page.getByRole("heading",{name:"Conceptual review",exact:true}).waitFor();
  await page.locator(".index-nav").getByRole("button",{name:"Error propagation",exact:true}).click();
  await page.locator(".index-main").getByRole("heading",{name:"Error propagation"}).waitFor();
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
  await page.getByRole("link",{name:"Show the knowledge graph"}).click();
  await page.getByRole("heading",{name:"Knowledge graph",exact:true}).waitFor();
  await page.locator(".graph-node").first().waitFor();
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
      modelLabels:provider === "codex" ? {"codex-second":"Codex Research Model"} : {}}});
  });
  await page.getByRole("button",{name:"Settings",exact:true}).click();
  const searchRoute = page.locator('#settings-form fieldset[data-role="search"]');
  await searchRoute.locator("select.provider").selectOption("codex");
  await searchRoute.locator("select.catalog-models").selectOption("codex-second");
  assert.equal(await searchRoute.locator("input.model").inputValue(),"codex-second");
  await page.getByRole("dialog").getByRole("button",{name:"Save",exact:true}).click();
  await page.locator(".board-toolbar").getByRole("button",{name:"Discover papers"}).click();
  await page.getByText("Search model · Codex CLI · Codex Research Model",{exact:true}).waitFor();
  await page.keyboard.press("Escape");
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
  await projectForm.locator("select.provider").selectOption("opencode");
  await projectForm.locator('datalist option[value="fixture/model-v1"]').waitFor({state:"attached"});
  await projectForm.locator("select.catalog-models").selectOption("fixture/model-v1");
  assert.equal(await projectForm.locator("input.model").inputValue(),"fixture/model-v1");
  await page.getByRole("button",{name:"Create and start research"}).click();
  await page.locator('[data-search="center"] .research-motion h2').getByText("Planning queries",{exact:true}).waitFor();
  const arriving=await page.request.post(local+"/api/papers",{headers:{"X-Review-Request":"1"},
    data:{project:2,identifier:"https://example.test/arrival",title:"An arriving publication"}});
  assert.ok(arriving.ok());
  activeResearch={...activeResearch,data:{stage:"agentSearch",progress:45,added:1,activity:"diffusion benchmarks",source:"arXiv",checked:1,total:2,stages:["plan","agentSearch"]}};
  await page.locator('[data-search="dock"] .top-card').getByText("An arriving publication",{exact:true}).waitFor();
  await page.locator(".research-motion .research-detail").getByText(/diffusion benchmarks.*arXiv/).waitFor();
  await page.locator("#content").focus();
  await page.keyboard.press("ArrowUp");
  await page.locator('[data-search="center"] .research-motion h2').getByText("Agent searches papers",{exact:true}).waitFor();
  await page.waitForFunction(() => localStorage.getItem("review-project")==="2");
  assert.equal(submitted.kind,"research");
  assert.equal(submitted.project,2);
  const added=await (await page.request.get(local+"/api/state?project=2")).json();
  assert.equal(added.project.settings.search.provider,"opencode");
  assert.equal(added.project.settings.verify.model,"fixture/model-v1");
  assert.equal(added.project.question,"How are diffusion models evaluated?");
  const workspace = join(parentFolder,"Open diffusion models");
  assert.equal(await realpath(added.project.workspace),await realpath(workspace));
  assert.match(await readFile(join(workspace,"index.md"),"utf8"),/Open diffusion models/);
  assert.equal(JSON.parse(await readFile(join(workspace,"project.json"),"utf8")).search.model,"fixture/model-v1");
  for (let index=0; index<9; index++) {
    const created=await page.request.post(local+"/api/projects",{headers:{"X-Review-Request":"1"},
      data:{title:`Independent research topic ${index}`,language:"en",parentFolder}});
    assert.ok(created.ok());
  }
  await page.reload();
  await page.locator('[data-search="center"] .research-motion h2').waitFor();
  const overflow=page.locator(".topic-overflow");
  await overflow.locator("summary").click();
  await overflow.getByRole("button",{name:"Independent research topic 8"}).click();
  await page.getByRole("tab",{name:"Independent research topic 8"}).waitFor();
  assert.equal(await page.getByRole("tab",{name:"Open diffusion models"}).getAttribute("data-busy"),"true");
  await page.getByRole("tab",{name:"Open diffusion models"}).click();
  await page.locator('[data-search="center"] .research-motion h2').waitFor();
  activeResearch={...activeResearch,state:"done",data:{added:1,progress:100,warnings:["Crossref: HTTP 429"]}};
  await page.locator("#toast").getByText("Added 1 · Catalogs temporarily rate-limited · Crossref",{exact:true}).waitFor();
  await page.locator(".top-tabs").getByRole("link",{name:"Publications",exact:true}).click();
  await page.locator('.graph-node[aria-label="An arriving publication"]').waitFor();
  await page.getByRole("tab",{name:"Independent research topic 8"}).click();
  await page.locator(".graph-empty").waitFor();
  assert.equal(await page.locator(".graph-node").count(),0);
  assert.equal(new URL(page.url()).searchParams.get("project"),"11");
  await page.getByRole("tab",{name:"Open diffusion models"}).click();
  await page.locator('.graph-node[aria-label="An arriving publication"]').waitFor();
  await page.reload();
  await page.locator('.graph-node[aria-label="An arriving publication"]').waitFor();
  assert.deepEqual(errors,[]);

  const mobile = await browser.newContext({viewport:{width:320,height:740},isMobile:true,hasTouch:true,deviceScaleFactor:2});
  const phone = await mobile.newPage();
  const mobileErrors = [];
  phone.on("pageerror",error=>mobileErrors.push(error.message));
  await phone.goto(local);
  await phone.getByRole("heading",{name:"Publication queue"}).waitFor();
  const fits = () => phone.evaluate(() => ({
    outer:document.documentElement.scrollWidth,
    viewport:window.innerWidth,
  }));
  let dimensions=await fits();
  assert.ok(dimensions.outer<=dimensions.viewport);
  await assertOutlines(phone, boardOutlines);
  const hits = await phone.locator(".arena .jump.next").evaluate(element => {
    const {x,y,width,height} = element.getBoundingClientRect();
    return width >= 44 && height >= 44 && element.contains(document.elementFromPoint(x+width/2,y+height/2));
  });
  assert.equal(hits,true);
  const oldMobile=await phone.locator(".top-card h2").textContent();
  const touchBox=await phone.locator(".top-card h2").boundingBox();
  const touch = await mobile.newCDPSession(phone);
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
  await phone.getByRole("button",{name:"Zoom in",exact:true}).tap();
  dimensions=await fits();
  assert.ok(dimensions.outer<=dimensions.viewport);
  await phone.getByRole("link",{name:"Review",exact:true}).last().tap();
  await phone.getByRole("heading",{name:"Conceptual review"}).waitFor();
  await phone.getByRole("link",{name:"Show the knowledge graph"}).tap();
  await phone.getByRole("heading",{name:"Knowledge graph",exact:true}).waitFor();
  await phone.getByRole("searchbox",{name:"Search concepts and sources"}).fill("unanimously wrong");
  await phone.getByRole("button",{name:"Search",exact:true}).tap();
  await phone.locator(".result-list button").first().waitFor();
  dimensions=await fits();
  assert.ok(dimensions.outer<=dimensions.viewport);
  assert.deepEqual(mobileErrors,[]);
  await mobile.close();
  console.log("Desktop and 320px touch browser workflows passed");
} finally {
  if (browser) await browser.close();
  processServer.kill();
  if (processServer.exitCode === null && processServer.signalCode === null) await once(processServer,"exit");
  await rm(dir,{recursive:true,force:true});
}

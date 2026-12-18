import {esc} from "./graph.js";
import {icon} from "./icons.js";

const topics = [
  ["Multi-agent systems","systems",/multi[- ]?agent|многоагент/i],
  ["Language models","debate",/transformer|language model|языков[а-я]* модел/i],
  ["Persuasion","influence",/persua|mislead|conformity|влияни|убежд/i],
  ["Systems","systems",/system|architect|network|filter|failure|hardware|систем|сет[ьи]|фильтр/i],
  ["Reasoning","reason",/reason|solv|math|logic|рассужд|логик/i],
  ["Agent interaction","debate",/debate|agent|discuss|агент|обсужден/i],
];
function story(p,lang) {
  const topic=topics.find(([, ,pattern])=>pattern.test(p.title));
  const theme=topic?.[1] || ["influence","systems","reason","debate"][[...p.title].reduce((n,c)=>n+c.codePointAt(0),0)%4];
  const ru=lang==="ru";
  const label=topic?.[0] || "Research";
  const abstract=p.abstract?.trim() || "";
  const matches=text=>ru?/[а-яё]/i.test(text):!/[а-яё]/i.test(text);
  const summary=p.summaries?.[lang];
  const local=(summary && matches(summary)?summary:"") || (matches(abstract)?abstract:"");
  const question=[p.title,local].flatMap(s=>s.split(/(?<=[.!?])\s+|:\s+/)).find(s=>matches(s) && s.endsWith("?") && s.length<=110);
  return {label,theme,local,abstract,question,excerpt:matches(abstract) && abstract.length>local.length?abstract:local};
}

// Use only local excerpts and bibliographic facts until a grounded guide is ready.
function preview(p,base,tr) {
  const sentences=base.excerpt.split(/(?<=[.!?])\s+/u);
  const excerpts=[...new Set(sentences.flatMap(s=>s.match(/.{1,175}(?:\s|$)|\S{1,175}/gu) || []).map(s=>s.trim()).filter(Boolean))];
  const items=[];
  if (base.question) items.push({text:base.question,label:tr("Вопрос","Question")});
  for (const text of excerpts) {
    if (text!==base.question) items.push({text,label:tr("Из аннотации","Abstract")});
  }
  const assessment=tr(p.triage?.ru,p.triage?.en);
  if (assessment && !items.some(item=>item.text===assessment)) {
    items.push({text:assessment,label:tr("Связь с темой","Relevance")});
  }
  if (!items.length) items.push({
    text:p.title,
    label:tr("Оригинал","Original")
  });
  return items.slice(0,14);
}

// A chart is valid only for comparable quantities with the same explicit unit.
function renderFigure(diagram,plan,lang,text) {
  const figures = [...(plan?.quote || text).matchAll(/(?<![\d.,+−-])(\d+(?:[.,]\d+)?)\s*(%|ms|s|MB|GB|мс|с|МБ|ГБ)(?![\p{L}\d])/gu)];
  const values=figures.map(m=>Number(m[1].replace(",",".")));
  if (!values.length || values.some(v=>!Number.isFinite(v))) return false;
  const display=m=>{
    const unit=lang==="ru"?({s:"с",ms:"мс",GB:"ГБ",MB:"МБ"}[m[2]] || m[2]):({с:"s",мс:"ms",ГБ:"GB",МБ:"MB"}[m[2]] || m[2]);
    return (lang==="ru"?m[1].replace(".",","):m[1].replace(",","."))+(unit==="%"?"":" ")+unit;
  };
  const labels=plan?.labels[lang];
  if (plan?.diagram==="compare" && plan.chart===true && values.length===labels.length &&
      figures.every(m=>m[2]===figures[0][2]) && Math.max(...values)>0) {
    diagram.dataset.kind="bars";
    diagram.replaceChildren(...figures.map((m,i)=>{
      const row=document.createElement("div");
      row.textContent=labels[i];
      const value=document.createElement("b");
      value.textContent=display(m);
      const bar=document.createElement("i");
      bar.style.width=100*values[i]/Math.max(...values)+"%";
      row.append(value,bar);
      return row;
    }));
    return true;
  }
  if (figures.length!==1 || !text.includes(figures[0][1])) return false;
  diagram.dataset.kind="stat";
  diagram.textContent=display(figures[0]);
  return true;
}

export function gallery(p,lang,expand,link,verify,photos,agent,detailsId="story-details") {
  const tr=(ru,en)=>lang==="ru"?ru:en;
  const {label,theme,local,abstract}=story(p,lang);
  const authors=p.authors || [];
  const lead=authors[0] || (p.origin==="Curated pilot"?tr("Стартовый корпус","Curated corpus"):p.origin) || tr("Публикация","Publication");
  const summary=local || tr("Оригинал публикации доступен по ссылке.","See the original publication via the link.");
  const authorLine=[lead+(authors.length>1?tr(" и др."," et al."):""),p.year].filter(Boolean).join(" · ");
  return `<header class="card-top"><b aria-hidden="true">${esc(lead.slice(0,1))}</b><span>${esc(authorLine)}</span>${expand}</header>
    <div class="card-main" data-palette="${theme}" role="group" aria-roledescription="${tr("Карусель","Carousel")}" aria-label="${esc(p.title)}">
      <div class="frames" aria-hidden="true"></div>
      <div class="story-meta"><span lang="en">${esc(label)}</span><b class="slide-count" aria-live="polite"></b></div>
      <svg class="orbit" aria-hidden="true" viewBox="0 0 440 210" fill="none">
        <g transform="rotate(-13 257 100)">
          ${Array.from({length:7},(_,i)=>' <ellipse cx="257" cy="100" rx="'+(62+i*45)+'" ry="'+(19+i*12)+'" stroke="currentColor" stroke-opacity=".28"/>').join("")}
          <g fill="currentColor"><circle cx="105" cy="100" r="4"/><circle cx="257" cy="131" r="6"/><circle cx="364" cy="100" r="3"/></g>
        </g>
      </svg>
      <div class="illustration">
      <button type="button" aria-label="${tr("Предыдущий слайд","Previous slide")}" data-step="-1">${icon("left",22)}</button>
      <div class="photo"><img hidden draggable="false" alt=""><div class="diagram"></div></div>
      <button type="button" aria-label="${tr("Следующий слайд","Next slide")}" data-step="1">${icon("right",22)}</button>
      </div>
      <div class="headline" aria-live="polite" aria-atomic="true"></div>
      <h2>${esc(p.title)}</h2>
    </div>
    <div class="card-foot"><small class="guide-status" role="status"></small>${link}</div>
    <div class="story-body">
      <div class="caption">${esc(summary)}</div>
      <button type="button" class="more" aria-controls="${detailsId}" aria-expanded="false">${tr("Подробнее","More")}</button>
      <section class="story-details" id="${detailsId}" hidden>
        <small>${esc(authors.join(", "))}</small>
        ${p.triage?.[lang]?`<p>${esc(p.triage[lang])}</p>`:""}
        ${abstract && abstract!==local?`<p><b>${tr("Оригинал аннотации","Original abstract")}</b><br>${esc(abstract)}</p>`:""}
        <p class="story-copy"></p>
        <blockquote class="guide-quote" hidden></blockquote>
        <small class="credit"></small>
        ${(detailsId==="saved-details" || p.guide) && !agent?"":agent?`<button class="btn small" data-generate="card">${tr("Создать серию агентом","Generate with search agent")}</button>`:verify?`<button class="btn small" data-generate="slides">${tr("Создать подписи","Generate captions")}</button>`:
          `<button class="btn small" data-action="settings">${tr("Выбрать модель для подписей","Choose a caption model")}</button>`}
        ${photos?`<button class="btn small" data-generate="photos">${tr("Создать фото · платно","Generate photos · paid")}</button>`:""}
      </section>
    </div>`;
}

export function bindGallery(card,p,lang,project,api,announce) {
  const tr=(ru,en)=>lang==="ru"?ru:en;
  const get=selector=>card.querySelector(selector);
  const details=get(".story-details"), more=get(".more"), main=get(".card-main"), photo=get(".photo");
  const base=story(p,lang);
  const initial=preview(p,base,tr);
  const tag=get(".story-meta span");
  function setTag(value) {
    tag.textContent=typeof value==="string" && /^[A-Za-z0-9][A-Za-z0-9 +&./-]{0,47}$/.test(value) && /[A-Za-z]/.test(value)?value:base.label;
  }
  let slides=initial.map(s=>s.text), index=Number(card.dataset.slide || 0), custom=false, plans=[], provisional=true;
  const image=get(".photo img"), diagram=get(".diagram"), status=get(".guide-status");
  const automatic=get('[data-generate="card"]'), photos=get('[data-generate="photos"]');
  function drawLabels(kind,labels) {
    diagram.dataset.kind=kind;
    diagram.replaceChildren(...labels.map(label=>{
      const item=document.createElement("span");
      item.textContent=label;
      return item;
    }));
  }
  function show(n) {
    index=(n+slides.length)%slides.length;
    card.dataset.slide=index;
    main.dataset.layout=index===0?"cover":index%2?"inset":"plain";
    get(".slide-count").textContent=(index+1)+" / "+slides.length;
    for (const [i,line] of [...get(".headline").children].entries()) line.setAttribute("aria-hidden",String(i!==index));
    const plan=plans[index];
    const figure=!custom && renderFigure(diagram,plan,lang,slides[index]);
    main.classList.toggle("has-figure",figure);
    for (const control of main.querySelectorAll("[data-step]")) control.disabled=slides.length===1;
    get(".guide-quote").hidden=!plan;
    if (plan) get(".guide-quote").textContent=tr("Фрагмент источника","Source excerpt")+" · “"+plan.quote+"”";
    if (!figure && plan) {
      drawLabels(plan.diagram,plan.labels[lang]);
    } else if (!figure) {
      // Only show a comparison when the abstract actually names both alternatives.
      const pair=slides[index].match(/(?:сравнивают|сопоставляют|разделяют|compar(?:e|es|ing|ed))\s+([^.,;:]{3,42}?)\s+(?:и|с|with|and|to)\s+([^.,;:]{3,42}?)(?=\s+(?:после|при|на|в|по|after|in|on|using|under|for)\s|[.,;:]|$)/iu);
      if (pair) {
        drawLabels("compare",pair.slice(1));
      } else {
        diagram.dataset.kind="preview";
        diagram.textContent=provisional?initial[index].label:tr("Слайд","Slide");
      }
    }
    get("h2").hidden=provisional && slides[index]===p.title;
    const columns=slides.length>12?4:3;
    image.style.width=columns*100+"%";
    photo.style.aspectRatio=custom?(columns===4?"1.5":"2"):"";
    image.style.transform="translate("+(-(index%columns)*100/columns)+"%,"+(-Math.floor(index/columns)*25)+"%)";
    get(".frames").childNodes.forEach((frame,i)=>frame.classList.toggle("lit",i<=index));
  }
  function update() {
    index=Math.min(index,slides.length-1);
    get(".frames").innerHTML="<i></i>".repeat(slides.length);
    // Layer the captions in one grid cell so the longest sets a stable height.
    get(".headline").replaceChildren(...slides.map((text,i)=>{
      const line=document.createElement("span");
      line.setAttribute("role","group");
      line.setAttribute("aria-roledescription",tr("Слайд","Slide"));
      line.setAttribute("aria-label",(i+1)+" / "+slides.length);
      line.textContent=text;
      if(text.length>48) line.className=text.length>90?"long":"dense";
      return line;
    }));
    if(provisional && !status.textContent) status.textContent=tr("Предпросмотр","Preview");
    image.hidden=!custom;
    diagram.hidden=custom;
    if (photos) {
      photos.hidden=provisional;
      photos.textContent=tr("Создать "+slides.length+" фото · платно","Generate "+slides.length+" photos · paid");
    }
    get(".story-copy").textContent=provisional?"":slides.join(" ");
    get(".credit").textContent=provisional?tr("Предпросмотр по доступным данным.","Preview based on available data."):tr("Подписи созданы ИИ.","AI-generated captions.");
    if(!provisional) get(".caption").textContent=base.local || slides.slice(1,3).join(" ");
    get(".caption").hidden=provisional && !!base.local && details.hidden;
    show(index);
  }
  update();
  more.onclick=()=>{
    details.hidden=!details.hidden;
    get(".caption").hidden=provisional && !!base.local && details.hidden;
    more.setAttribute("aria-expanded",String(!details.hidden));
    more.textContent=details.hidden?tr("Подробнее","More"):tr("Свернуть","Less");
    if (!details.hidden) get(".story-body").scrollIntoView({block:"nearest"});
    else card.scrollIntoView({block:"nearest"});
  };
  for (const button of card.querySelectorAll("[data-step]")) button.onclick=()=>show(index+Number(button.dataset.step));
  card.onkeydown=event=>{
    if (event.key!=="ArrowLeft" && event.key!=="ArrowRight") return;
    event.preventDefault();
    event.stopPropagation();
    show(index+(event.key==="ArrowLeft"?-1:1));
  };
  let start;
  photo.onpointerdown=e=>{
    if (!e.isPrimary || e.button!==0) return;
    start={x:e.clientX,y:e.clientY,id:e.pointerId};
    photo.setPointerCapture(e.pointerId);
  };
  card.onpointercancel=()=>{start=null;};
  card.onpointerup=e=>{
    if (start?.id!==e.pointerId) return;
    const dx=e.clientX-start.x,dy=e.clientY-start.y;
    start=null;
    if (Math.abs(dx)>Math.max(25,Math.abs(dy))) show(index+(dx<0?1:-1));
    else if (Math.hypot(dx,dy)<6) show(index+(e.clientX<photo.getBoundingClientRect().left+photo.clientWidth/2?-1:1));
  };

  const buttons=card.querySelectorAll("[data-generate]");
  buttons.forEach(b=>b.disabled=true);
  const key=JSON.stringify([project,p.id,p.title,base.local,base.abstract,lang,p.guide?.[0]]);
  let cache, url;
  let previous;
  const valid=items=>Array.isArray(items) && items.length>=5 && items.length<=14 && items.every(s=>typeof s==="string" &&
    s.trim() && s.length<=180 && (lang==="ru"?/[а-яё]/i.test(s):!/[а-яё]/i.test(s))) && new Set(items.map(s=>s.trim().toLowerCase())).size===items.length;
  async function apply(data) {
    if (data.slides && !valid(data.slides)) throw new Error();
    if (data.image) {
      const img=new Image();
      img.src="data:image/webp;base64,"+data.image;
      await img.decode();
      if(img.width!==1536 || img.height!==1024) throw new Error();
      get(".photo img").src=img.src;
      custom=true;
    }
    if (data.slides) {
      setTag(data.tag);
      status.textContent="";
      slides=data.slides;
      provisional=false;
      plans=[];
    }
    update();
  }
  async function follow(data) {
    if (automatic) automatic.hidden=true;
    while (card.isConnected) {
      if (!data) data=await api("card",null,{project,paper:p.id});
      if (!card.isConnected) return;
      if (data.state==="ready") {
        if (!Array.isArray(data.slides) || !valid(data.slides.map(s=>s[lang]))) throw new Error();
        setTag(data.tag);
        provisional=false;
        plans=data.slides;
        slides=plans.map(s=>s[lang]);
        status.textContent="";
        update();
        if (data.image) {
          try { await apply({image:data.image}); } catch { data.photoFailed=true; }
        }
        if (data.photoFailed) status.textContent=tr("Фото недоступны. Показаны схемы.","Photos unavailable. Showing diagrams.");
        return;
      }
      if (!["queued","running"].includes(data.state)) {
        const missing=data.state==="missing";
        status.textContent=missing?tr("Добавьте текст статьи для создания серии.","Add source text to generate slides."):
          tr("Серия не создана. Можно повторить попытку.","Guide unavailable. You can try again.");
        if (data.error==="timeout") status.textContent=tr("Агент не успел создать серию. Повторите попытку.","Guide generation timed out. Try again.");
        if (data.error==="variant_unavailable") status.textContent=tr("Выберите другой уровень рассуждения в настройках поиска.","Choose another reasoning level in search settings.");
        if (data.error==="quota") status.textContent=tr("Достигнут лимит модели. Подождите или смените модель поиска.","Model limit reached. Wait or change the search model.");
        if(automatic) {
          automatic.hidden=missing;
          if(!missing) automatic.textContent=tr("Повторить генерацию","Retry generation");
        }
        return;
      }
      status.textContent=data.state==="queued"?tr("Серия в очереди","Guide queued"):tr("Агент создаёт слайды…","Agent is creating slides…");
      await new Promise(resolve=>setTimeout(resolve,2200));
      data=null;
    }
  }
  async function restore() {
    if (p.guide) await follow();
    if (!window.caches) return;
    const hash=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(key));
    url="/reading-guide/"+Array.from(new Uint8Array(hash),n=>n.toString(16).padStart(2,"0")).join("");
    cache=await caches.open("reading-guides-v1");
    const hit=await cache.match(url);
    if (!hit || !card.isConnected) return;
    const data=await hit.json();
    const source=await api("source",null,{project,paper:p.id});
    if (source.version!==data.version || (plans.length && data.slides)) return;
    await apply(data);
    previous=data;
  }
  restore().catch(()=>{if(automatic) automatic.hidden=false;}).finally(()=>buttons.forEach(b=>b.disabled=false));

  for (const button of buttons) button.onclick=async()=>{
    const kind=button.dataset.generate, text=button.textContent;
    if (kind==="slides" && custom && !confirm(tr("Заменить подписи и сбросить созданные фото?","Replace captions and reset generated photos?"))) return;
    if (kind==="photos" && !confirm(tr("Передать название и подписи в OpenAI для платной генерации "+slides.length+" фото?","Send title and captions to OpenAI to generate "+slides.length+" photos for a fee?"))) return;
    buttons.forEach(b=>b.disabled=true);
    button.textContent=tr("Генерация…","Generating…");
    try {
      if(kind==="card") {
        await follow(await api("card",{project,paper:p.id}));
        return;
      }
      const source=await api("source",null,{project,paper:p.id});
      const result=await api(kind,{project,paper:p.id,...(kind==="photos"?{slides}:{})});
      if(!result[kind==="slides"?"slides":"image"]) throw new Error();
      const data=kind==="slides"?{slides:result.slides,tag:result.tag}:{slides:previous?.slides,tag:previous?.tag,image:result.image};
      data.version=source.version;
      await apply(data);
      if (kind==="slides" && custom) {
        image.removeAttribute("src");
        custom=false;
        update();
      }
      previous=data;
      try {
        await cache.put(url,new Response(JSON.stringify(data)));
      } catch {
        announce(tr("Серия доступна до закрытия карточки. Кэш недоступен.","Cache unavailable. This series is temporary."),6000);
      }
      if (card.isConnected) main.scrollIntoView({block:"nearest"});
    } catch {
      if(automatic) automatic.hidden=false;
      announce(tr("Не удалось создать серию. Исходная карточка сохранена.","Generation failed. The original card is unchanged."),6000);
    } finally {
      button.textContent=text;
      buttons.forEach(b=>b.disabled=false);
    }
  };
}

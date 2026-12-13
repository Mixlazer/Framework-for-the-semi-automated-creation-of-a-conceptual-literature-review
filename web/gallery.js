import {esc} from "./graph.js";
import {icon} from "./icons.js";

const topics = {
  influence:["Убеждение","Persuasion",/persua|mislead|conformity|влияни|убежд/i],
  systems:["Устройство систем","Systems",/system|architect|network|filter|failure|hardware|систем|сет[ьи]|фильтр/i],
  reason:["Рассуждение","Reasoning",/reason|solv|math|logic|рассужд|логик/i],
  debate:["Обсуждение","Discussion",/debate|agent|discuss|агент|обсужден/i],
};
function story(p,lang) {
  const topic=Object.keys(topics).find(key=>topics[key][2].test(p.title));
  const theme=topic || Object.keys(topics)[[...p.title].reduce((n,c)=>n+c.codePointAt(0),0)%4];
  const ru=lang==="ru";
  const label=topic?topics[topic][ru?0:1]:ru?"Исследование":"Research";
  const abstract=p.abstract?.trim() || "";
  const matches=text=>ru?/[а-яё]/i.test(text):!/[а-яё]/i.test(text);
  const summary=p.summaries?.[lang];
  const local=(summary && matches(summary)?summary:"") || (matches(abstract)?abstract:"");
  return {label,theme,local,abstract};
}

export function gallery(p,lang,expand,link,verify,photos,agent,detailsId="story-details") {
  const tr=(ru,en)=>lang==="ru"?ru:en;
  const {label,theme,local,abstract}=story(p,lang);
  const authors=p.authors || [];
  const lead=authors[0] || (p.origin==="Curated pilot"?tr("Стартовый корпус","Curated corpus"):p.origin) || tr("Публикация","Publication");
  const summary=local || tr("Оригинал публикации доступен по ссылке.","See the original publication via the link.");
  const authorLine=[lead+(authors.length>1?tr(" и др."," et al."):""),p.year].filter(Boolean).join(" · ");
  return `<header class="card-top"><b aria-hidden="true">${esc(lead.slice(0,1))}</b><span>${esc(authorLine)}</span>${expand}</header>
    <div class="card-main" data-theme="${theme}">
      <div class="frames" aria-hidden="true">${"<i></i>".repeat(11)}</div>
      <div class="story-meta"><span>${esc(label)}</span><b></b></div>
      <div class="photo" hidden><img hidden draggable="false" alt=""><div class="diagram"></div></div>
      <small class="guide-status" role="status"></small>
      <div class="headline" aria-live="polite" aria-atomic="true"></div>
      <h2>${esc(p.title)}</h2>
    </div>
    <div class="card-foot">
      <button type="button" aria-label="${tr("Предыдущий слайд","Previous slide")}" data-step="-1">${icon("left",20)}</button>
      <button type="button" aria-label="${tr("Следующий слайд","Next slide")}" data-step="1">${icon("right",20)}</button>
      <span class="slide-count"></span>${link}
    </div>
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
        ${p.guide && !agent?"":agent?`<button class="btn small" data-generate="card">${tr("Создать серию агентом","Generate with search agent")}</button>`:verify?`<button class="btn small" data-generate="slides">${tr("Создать 11 подписей","Generate 11 captions")}</button>`:
          `<button class="btn small" data-action="settings">${tr("Выбрать модель для подписей","Choose a caption model")}</button>`}
        ${photos?`<button class="btn small" data-generate="photos">${tr("Создать 11 фото · платно","Generate 11 photos · paid")}</button>`:""}
      </section>
    </div>`;
}

export function bindGallery(card,p,lang,project,api,announce) {
  const tr=(ru,en)=>lang==="ru"?ru:en;
  const get=selector=>card.querySelector(selector);
  const details=get(".story-details"), more=get(".more"), main=get(".card-main"), photo=get(".photo");
  const base=story(p,lang);
  let slides=[], index=0, custom=false, plans=[];
  const image=get(".photo img"), diagram=get(".diagram"), status=get(".guide-status");
  const automatic=get('[data-generate="card"]'), photos=get('[data-generate="photos"]');
  function show(n) {
    if (!slides.length) return;
    index=(n+11)%11;
    main.dataset.layout=["cover","inset","reverse"][index%3];
    get(".story-meta b").textContent=get(".slide-count").textContent=(index+1)+" / 11";
    for (const [i,line] of [...get(".headline").children].entries()) line.setAttribute("aria-hidden",String(i!==index));
    const plan=plans[index];
    if (plan) {
      diagram.dataset.kind=plan.diagram;
      diagram.replaceChildren(...plan.labels[lang].map(label=>{
        const item=document.createElement("span");
        item.textContent=label;
        return item;
      }));
      get(".guide-quote").textContent=tr("Фрагмент источника","Source excerpt")+" · “"+plan.quote+"”";
      get(".guide-quote").hidden=false;
    }
    image.style.transform="translate("+(-(index%3)*100/3)+"%,"+(-Math.floor(index/3)*25)+"%)";
    get(".frames").childNodes.forEach((frame,i)=>frame.classList.toggle("lit",i<=index));
  }
  function update() {
    // Layer the captions in one grid cell so the longest sets a stable height.
    get(".headline").replaceChildren(...slides.map(text=>{
      const line=document.createElement("span");
      line.textContent=text;
      if(text.length>48) line.className=text.length>90?"long":"dense";
      return line;
    }));
    const ready=!!slides.length;
    for(const element of card.querySelectorAll(".frames,.story-meta b,.headline,[data-step],.slide-count")) element.hidden=!ready;
    photo.hidden=!custom && !plans.length;
    image.hidden=!custom;
    diagram.hidden=custom;
    if (photos) photos.hidden=!ready;
    main.classList.toggle("plain",!ready);
    get(".story-copy").textContent=slides.join(" ");
    get(".credit").textContent=ready?tr("Подписи созданы ИИ.","AI-generated captions."):"";
    if(ready) get(".caption").textContent=base.local || slides.slice(1,3).join(" ");
    show(index);
  }
  update();
  more.onclick=()=>{
    details.hidden=!details.hidden;
    more.setAttribute("aria-expanded",String(!details.hidden));
    more.textContent=details.hidden?tr("Подробнее","More"):tr("Свернуть","Less");
    if (!details.hidden) get(".story-body").scrollIntoView({block:"nearest"});
    else card.scrollIntoView({block:"nearest"});
  };
  for (const button of card.querySelectorAll("[data-step]")) button.onclick=()=>show(index+Number(button.dataset.step));
  card.onkeydown=event=>{
    if (!slides.length) return;
    if (event.key!=="ArrowLeft" && event.key!=="ArrowRight") return;
    event.preventDefault();
    event.stopPropagation();
    show(index+(event.key==="ArrowLeft"?-1:1));
  };
  let start;
  photo.onpointerdown=e=>{
    if (!e.isPrimary || e.button!==0) return;
    start={x:e.clientX,y:e.clientY,id:e.pointerId};
    if(e.pointerType!=="mouse") photo.setPointerCapture(e.pointerId);
  };
  card.onpointercancel=()=>{start=null;};
  card.onpointerup=e=>{
    if (start?.id!==e.pointerId) return;
    const dx=e.clientX-start.x,dy=e.clientY-start.y;
    start=null;
    if (e.pointerType!=="mouse" && Math.abs(dx)>Math.max(25,Math.abs(dy))) show(index+(dx<0?1:-1));
    else if (Math.hypot(dx,dy)<6) show(index+(e.clientX<photo.getBoundingClientRect().left+photo.clientWidth/2?-1:1));
  };

  const buttons=card.querySelectorAll("[data-generate]");
  buttons.forEach(b=>b.disabled=true);
  const key=JSON.stringify([project,p.id,p.title,base.local,base.abstract,lang,p.guide?.[0]]);
  let cache, url;
  let previous;
  const valid=items=>Array.isArray(items) && items.length===11 && items.every(s=>typeof s==="string" &&
    s.trim() && s.length<=180 && (lang==="ru"?/[а-яё]/i.test(s):!/[а-яё]/i.test(s))) && new Set(items).size===11;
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
    if (data.slides) slides=data.slides;
    update();
  }
  async function follow(data) {
    if (automatic) automatic.hidden=true;
    while (card.isConnected) {
      if (!data) data=await api("card",null,{project,paper:p.id});
      if (!card.isConnected) return;
      if (data.state==="ready") {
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
        if(automatic) {
          automatic.hidden=missing;
          if(!missing) automatic.textContent=tr("Повторить генерацию","Retry generation");
        }
        return;
      }
      status.textContent=data.state==="queued"?tr("Серия в очереди","Guide queued"):tr("Агент создаёт 11 слайдов…","Agent is creating 11 slides…");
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
    if (kind==="photos" && !confirm(tr("Передать название и подписи в OpenAI для платной генерации 11 фото?","Send title and captions to OpenAI to generate 11 photos for a fee?"))) return;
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
      const data=kind==="slides"?{slides:result.slides}:{slides:previous?.slides,image:result.image};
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

import {esc} from "./graph.js";
import {icon} from "./icons.js";

const topics = [
  ["Multi-agent systems","systems",/multi[- ]?agent|многоагент/i],
  ["Attention mechanisms","debate",/\b(?:self[- ]?)?attention\b|механизм[а-я]* внимани/i],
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
  if (!items.length && base.abstract) {
    for (const text of base.abstract.split(/(?<=[.!?])\s+/u)) {
      if (text.trim()) items.push({text,label:tr("Оригинал аннотации","Original abstract")});
    }
  }
  if (!items.length) items.push({
    text:p.title,
    label:tr("Оригинал","Original")
  });
  return items.slice(0,14);
}

const sections = {
  question:["Вопрос исследования","Research question"], context:["Контекст","Context"],
  method:["Как это работает","How it works"], comparison:["Сравнение","Comparison"],
  result:["Результаты","Results"], limitation:["Ограничения","Limitations"],
  takeaway:["Главный вывод","Takeaway"],
};
const sourceLabels = {
  article:["Текст arXiv","arXiv text"], abstract:["Аннотация","Abstract"], excerpt:["Выдержка","Excerpt"], fulltext:["Полный текст","Full text"],
};

// Decorative engraved lines carry no quantitative information.
function engraving(theme) {
  const paths=Array.from({length:24},(_,i)=>{
    if (theme==="debate" || theme==="influence") {
      return `<ellipse cx="350" cy="106" rx="${22+13*i}" ry="${8+4.4*i}" transform="rotate(-14 350 106)"/>`;
    }
    return `<path d="M-5 ${98+i*4} C 130 ${174-i*4} 228 ${-134+i*13} 570 ${116-i*2}"/>`;
  });
  return `<svg class="engraving" viewBox="0 0 560 200" preserveAspectRatio="xMidYMid slice" aria-hidden="true" fill="none" stroke="currentColor" stroke-width=".8">${paths.join("")}</svg>`;
}

// A chart is valid only for comparable quantities with the same explicit unit.
function renderFigure(diagram,plan,lang,text,coverMetric=false) {
  const source=(plan?.quote || text).replace(/\bBLEU score of (\d+(?:\.\d+)?)/gi,"$1 BLEU");
  const figures = [...source.matchAll(/(?<![\d.,+−-])([+−-]?\d+(?:[.,]\d+)?)\s*(%|ms|s|MB|GB|мс|с|МБ|ГБ|×|x|times|раза?|BLEU|FPS)(?![\p{L}\d])/gu)];
  const values=figures.map(m=>Number(m[1].replace(",",".")));
  if (!values.length || values.some(v=>!Number.isFinite(v))) return false;
  const display=m=>{
    const unit=/^(?:x|×|times|раза?)$/u.test(m[2])?"×":lang==="ru"?({s:"с",ms:"мс",GB:"ГБ",MB:"МБ"}[m[2]] || m[2]):({с:"s",мс:"ms",ГБ:"GB",МБ:"MB"}[m[2]] || m[2]);
    return (lang==="ru"?m[1].replace(".",","):m[1].replace(",","."))+(["%","×"].includes(unit)?"":" ")+unit;
  };
  const labels=plan?.labels[lang];
  if (!coverMetric && plan?.diagram==="compare" && plan.chart===true && values.every(v=>v>=0) && values.length===labels.length &&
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
  // A result and a margin ("28.4 BLEU, up by 2 BLEU") are not two comparable scores.
  if (figures.length!==1 && (plan?.section!=="result" || plan.chart)) return false;
  const before=source.slice(0,figures[0].index);
  if (/(?:[<>≈~≤≥]|over|under|about|up to|at (?:least|most)|more than|less than|более|около|менее)\s*$/iu.test(before)) return false;
  const normalized=s=>s.replaceAll(",",".").replace(/\s*(?:times|раза?|x)(?![\p{L}\d])/gu,"×").replaceAll(" ","");
  const amount=display(figures[0]);
  const position=normalized(text).indexOf(normalized(amount));
  if (position<0 || /[\d.]/.test(normalized(text)[position-1] || "")) return false;
  const sign=normalized(text)[position-1];
  diagram.dataset.kind="stat";
  diagram.textContent=(sign && "+−-".includes(sign)?sign:"")+amount;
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
      ${engraving(theme)}
      <nav class="frames" aria-label="${tr("Перейти к слайду","Go to slide")}"></nav>
      <div class="story-meta"><span lang="en">${esc(label)}</span><em></em><b class="slide-count" aria-live="polite"></b></div>
      <div class="story-heading"></div>
      <div class="illustration">
      <button type="button" aria-label="${tr("Предыдущий слайд","Previous slide")}" data-step="-1">${icon("left",22)}</button>
      <div class="photo"><img hidden draggable="false" alt=""><div class="diagram"></div></div>
      <button type="button" aria-label="${tr("Следующий слайд","Next slide")}" data-step="1">${icon("right",22)}</button>
      </div>
      <div class="headline" aria-live="polite" aria-atomic="true"></div>
      <div class="slide-context" hidden></div>
      <h2>${esc(p.title)}</h2>
      <div class="folio"><span></span><span>${esc(p.arxiv?"arXiv "+p.arxiv:p.doi?"DOI "+p.doi:"")}</span></div>
    </div>
    <div class="card-foot"><small class="guide-status" role="status"></small>${link}</div>
    <div class="story-body">
      <div class="caption">${esc(summary)}</div>
      <button type="button" class="more" aria-controls="${detailsId}" aria-expanded="false">${tr("Подробнее","More")}</button>
      <section class="story-details" id="${detailsId}" hidden>
        <blockquote class="guide-quote" hidden></blockquote>
        <small>${esc(authors.join(", "))}</small>
        ${p.triage?.[lang]?`<p>${esc(p.triage[lang])}</p>`:""}
        ${abstract && abstract!==local?`<p><b>${tr("Оригинал аннотации","Original abstract")}</b><br>${esc(abstract)}</p>`:""}
        <ol class="story-copy"></ol>
        <small class="credit"></small>
        ${(detailsId==="saved-details" || p.guide) && !agent?"":agent?`<button class="btn small" data-generate="card">${tr("Создать серию","Generate slides")}</button>`:verify?`<button class="btn small" data-generate="slides">${tr("Создать подписи","Generate captions")}</button>`:
          `<button class="btn small" data-action="settings">${tr("Выбрать модель для подписей","Choose a caption model")}</button>`}
        ${photos?`<button class="btn small" data-generate="photos">${tr("Создать фото · платно","Generate photos · paid")}</button>`:""}
      </section>
    </div>`;
}

function openFigures(items,selected,tr) {
  const box=document.createElement("dialog");
  box.className="paper-zoom";
  const title=tr("Рисунки из статьи","Original figures");
  box.setAttribute("aria-label",title);
  box.innerHTML=`<header><strong>${title}</strong><button class="icon-btn" type="button" aria-label="${tr("Закрыть","Close")}">${icon("cross",20)}</button></header>`;
  box.querySelector("button").onclick=()=>box.close();
  box.onclose=()=>box.remove();
  for (const item of items) {
    const figure=document.createElement("figure");
    const link=document.createElement("a");
    link.href=item.url;
    link.rel="noopener noreferrer";
    link.target="_blank";
    link.textContent=tr("Рис. ","Fig. ")+item.number+" · arXiv ↗";
    const caption=document.createElement("figcaption");
    caption.append(link,"  ",item.caption);
    figure.append(...item.nodes.map(node=>node.cloneNode()),caption);
    box.append(figure);
  }
  document.body.append(box);
  box.showModal();
  if (selected) box.children[items.indexOf(selected)+1].scrollIntoView({block:"start"});
}

export function bindGallery(card,p,lang,project,api,announce,originals=false) {
  const tr=(ru,en)=>lang==="ru"?ru:en;
  const get=selector=>card.querySelector(selector);
  const details=get(".story-details"), more=get(".more"), main=get(".card-main"), photo=get(".photo");
  const base=story(p,lang);
  const initial=preview(p,base,tr);
  const tag=get(".story-meta span");
  let topic=base.label;
  function setTag(value) {
    topic=typeof value==="string" && /^[A-Za-z0-9][A-Za-z0-9 +&./-]{0,47}$/.test(value) && /[A-Za-z]/.test(value)?value:base.label;
  }
  const resume=Number(card.dataset.slide || 0);
  let slides=initial.map(s=>s.text), index=resume, custom=false, plans=[], provisional=true;
  let sourceKind="", partial=false, moved=false;
  const image=get(".photo img"), diagram=get(".diagram"), status=get(".guide-status");
  const automatic=get('[data-generate="card"]'), photos=get('[data-generate="photos"]');
  let figures=[];
  const browse=document.createElement("button"), art=document.createElement("button");
  browse.type=art.type="button";
  browse.hidden=art.hidden=true;
  art.className="original-art";
  get(".folio span").after(browse);
  photo.after(art);
  browse.onclick=()=>openFigures(figures,null,tr);
  function showOriginal(figure) {
    art.hidden=!figure;
    photo.hidden=!!figure;
    main.classList.toggle("has-original",!!figure);
    if (!figure) return;
    const label=tr("Рис. ","Fig. ")+figure.number;
    art.setAttribute("aria-label",tr("Увеличить рисунок ","Enlarge figure ")+figure.number);
    const badge=document.createElement("span");
    badge.innerHTML=icon("search",16);
    badge.prepend(label);
    art.replaceChildren(...figure.nodes,badge);
    art.onclick=()=>openFigures(figures,figure,tr);
  }
  async function loadFigures() {
    const data=await api("figures",null,{project,paper:p.id});
    for (const item of data.figures) {
      if (!card.isConnected) return;
      const nodes=item.images.map(src=>{
        const img=new Image();
        img.alt=item.caption;
        img.draggable=false;
        img.src=src;
        return img;
      });
      try { await Promise.all(nodes.map(img=>img.decode())); } catch { continue; }
      figures.push({...item,nodes});
    }
    if (!card.isConnected || !figures.length) return;
    browse.textContent=tr("Рисунки","Figures")+" · "+figures.length;
    browse.hidden=false;
    show(index);
  }
  function drawLabels(kind,labels,notes) {
    diagram.dataset.kind=kind;
    diagram.classList.toggle("annotated",!!notes);
    diagram.replaceChildren(...labels.map((label,i)=>{
      const item=document.createElement("span");
      const term=document.createElement("strong");
      term.textContent=label;
      item.append(term);
      if (notes?.[i]) {
        const note=document.createElement("small");
        note.textContent=notes[i];
        item.append(note);
      }
      return item;
    }));
  }
  function show(n) {
    index=(n+slides.length)%slides.length;
    card.dataset.slide=index;
    get(".slide-count").textContent=(index+1)+" / "+slides.length;
    for (const [i,line] of [...get(".headline").children].entries()) line.setAttribute("aria-hidden",String(i!==index));
    const plan=plans[index];
    const original=!custom && index>0 && figures.find(f=>f.number===plan?.figure &&
      f.caption.toLowerCase().includes(plan.quote.toLowerCase()));
    showOriginal(original);
    const cover=index===0 && !partial && (!plan?.section || plan.section==="question");
    const section=plan?.section || (index===slides.length-1 ? "takeaway" :
      ({compare:"comparison",flow:"method",cycle:"method",group:"context"}[plan?.diagram] || "result"));
    main.dataset.layout=cover?"cover":section;
    const heading=plan?.heading?.[lang];
    const label=plan?tr(...(sections[section] || sections.result)):initial[index]?.label;
    get(".story-heading").textContent=heading && heading!==slides[index]?heading:"";
    get(".story-heading").hidden=cover || !get(".story-heading").textContent;
    tag.textContent=topic;
    get(".story-meta em").textContent=cover?"":label || "";
    const origin=sourceLabels[sourceKind];
    get(".folio span").textContent=origin?tr(...origin):provisional?tr("Предпросмотр","Preview"):tr("Серия слайдов","Reading guide");
    diagram.classList.remove("annotated");
    // Attribute a cover result to the same source as the slide that explains it.
    const ownFigure=!custom && renderFigure(diagram,plan,lang,slides[index]);
    const answer=cover && plans[1]?.section==="result" ? slides[1] : "";
    const answerFigure=!ownFigure && !custom && cover && !!plans[1] &&
      renderFigure(diagram,plans[1],lang,answer || slides[index],true);
    const figure=ownFigure || answerFigure;
    main.classList.toggle("has-figure",figure);
    for (const control of main.querySelectorAll("[data-step]")) control.disabled=slides.length===1;
    get(".guide-quote").hidden=!plan;
    if (plan) get(".guide-quote").textContent=tr("Фрагмент источника","Source excerpt")+" · “"+(answerFigure || answer?plans[1]:plan).quote+"”";
    if (!figure && plan) {
      drawLabels(plan.diagram,plan.labels[lang],!cover && plan.details?.[lang]);
    } else if (!figure) {
      // Only show a comparison when the abstract actually names both alternatives.
      const pair=slides[index].match(/(?:сравнивают|сопоставляют|разделяют|compar(?:e|es|ing|ed))\s+([^.,;:]{3,42}?)\s+(?:и|с|with|and|to)\s+([^.,;:]{3,42}?)(?=\s+(?:после|при|на|в|по|after|in|on|using|under|for)\s|[.,;:]|$)/iu);
      if (pair) {
        drawLabels("compare",pair.slice(1));
      } else {
        diagram.dataset.kind="preview";
        diagram.textContent="";
      }
    }
    const context=get(".slide-context");
    context.replaceChildren();
    if (answer && answer!==slides[index]) {
      context.textContent=answer;
    } else if (!cover && (original || custom || figure) && plan?.details?.[lang]) {
      for (const [i,note] of plan.details[lang].entries()) {
        const row=document.createElement("div"), name=document.createElement("strong");
        name.textContent=plan.labels[lang][i];
        row.append(name," · ",note);
        context.append(row);
      }
    }
    context.hidden=!context.childNodes.length;
    get("h2").hidden=provisional && slides[index]===p.title;
    const columns=slides.length>12?4:3;
    image.style.width=columns*100+"%";
    photo.style.aspectRatio=custom?(columns===4?"1.5":"2"):"";
    image.style.transform="translate("+(-(index%columns)*100/columns)+"%,"+(-Math.floor(index/columns)*25)+"%)";
    get(".frames").childNodes.forEach((frame,i)=>{
      frame.classList.toggle("lit",i<=index);
      frame.setAttribute("aria-current",String(i===index));
    });
  }
  function update() {
    index=Math.min(index,slides.length-1);
    get(".frames").innerHTML=slides.map((_,i)=>`<button type="button" data-slide-index="${i}" aria-label="${tr("Слайд","Slide")} ${i+1}"><i></i></button>`).join("");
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
      photos.hidden=provisional || partial;
      photos.textContent=tr("Создать "+slides.length+" фото · платно","Generate "+slides.length+" photos · paid");
    }
    get(".story-copy").replaceChildren(...(provisional?[]:slides).map((text,i)=>{
      const row=document.createElement("li");
      const plan=plans[i];
      if (plan?.heading?.[lang]) {
        const heading=document.createElement("strong");
        heading.textContent=plan.heading[lang];
        row.append(heading);
      }
      row.append(text);
      if (plan?.details?.[lang]) {
        for (const [j,note] of plan.details[lang].entries()) {
          const detail=document.createElement("div");
          detail.textContent=plan.labels[lang][j]+" · "+note;
          row.append(detail);
        }
      }
      return row;
    }));
    get(".credit").textContent=provisional?tr("Предпросмотр по доступным данным.","Preview based on available data."):tr("Подписи созданы ИИ.","AI-generated captions.");
    if (!provisional) get(".caption").textContent=base.local || "";
    get(".caption").hidden=details.hidden || !get(".caption").textContent;
    show(index);
  }
  update();
  if (originals && p.arxiv) loadFigures().catch(()=>{}); // Offline reading retains verified diagrams.
  more.onclick=()=>{
    details.hidden=!details.hidden;
    get(".caption").hidden=details.hidden || !get(".caption").textContent;
    more.setAttribute("aria-expanded",String(!details.hidden));
    more.textContent=details.hidden?tr("Подробнее","More"):tr("Свернуть","Less");
    if (!details.hidden) get(".story-body").scrollIntoView({block:"nearest"});
    else card.scrollIntoView({block:"nearest"});
  };
  function move(n) {
    moved=true;
    show(n);
  }
  get(".frames").onclick=event=>{
    const button=event.target.closest("[data-slide-index]");
    if (button) move(Number(button.dataset.slideIndex));
  };
  for (const button of card.querySelectorAll("[data-step]")) button.onclick=()=>move(index+Number(button.dataset.step));
  card.onkeydown=event=>{
    if (event.shiftKey || event.key!=="ArrowLeft" && event.key!=="ArrowRight") return;
    event.preventDefault();
    event.stopPropagation();
    move(index+(event.key==="ArrowLeft"?-1:1));
  };
  let start;
  let swiped=false;
  art.addEventListener("click",event=>{
    if (swiped && event.detail) event.stopImmediatePropagation();
  },true);
  art.onpointerdown=photo.onpointerdown=e=>{
    if (!e.isPrimary || e.button!==0) return;
    start={x:e.clientX,y:e.clientY,id:e.pointerId};
    swiped=false;
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  card.onpointercancel=()=>{start=null;};
  card.onpointerup=e=>{
    if (start?.id!==e.pointerId) return;
    const dx=e.clientX-start.x,dy=e.clientY-start.y;
    start=null;
    if (Math.abs(dx)>Math.max(25,Math.abs(dy))) {
      swiped=true;
      move(index+(dx<0?1:-1));
    } else if (photo.contains(e.target) && Math.hypot(dx,dy)<6) move(index+(e.clientX<photo.getBoundingClientRect().left+photo.clientWidth/2?-1:1));
  };

  const buttons=card.querySelectorAll("[data-generate]");
  buttons.forEach(b=>b.disabled=true);
  const key=JSON.stringify([project,p.id,p.title,base.local,base.abstract,lang,p.guide?.[0]]);
  let cache, url;
  let previous;
  const valid=(items,min=5)=>Array.isArray(items) && items.length>=min && items.length<=14 && items.every(s=>typeof s==="string" &&
    s.trim() && s.length<=320 && (lang==="ru"?/[а-яё]/i.test(s):!/[а-яё]/i.test(s))) && new Set(items.map(s=>s.trim().toLowerCase())).size===items.length;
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
  function issue(code) {
    const reasons={
      unmatched_quote:tr("Не удалось сверить цитаты с текстом статьи.","Some quotes did not match the source."),
      invalid_caption:tr("Подписи не прошли языковую проверку.","Captions failed language checks."),
      invalid_diagram:tr("В ответе недостаёт подписей к схемам.","Some diagram labels are missing."),
      shorter:tr("Новая серия оказалась короче.","The new series was shorter."),
      invalid_count:tr("Недостаточно проверенных слайдов.","Too few slides passed verification."),
      duplicate_slide:tr("Модель повторила слайды.","The model repeated slides."),
      invalid_json:tr("Модель вернула неполный ответ.","The model returned an incomplete response."),
      interrupted:tr("Создание слайдов прервано.","Slide generation was interrupted."),
      timeout:tr("Истекло время ожидания модели.","The model timed out."),
      variant_unavailable:tr("Смените уровень рассуждения модели карточек.","Change the card model’s reasoning level."),
      quota:tr("Исчерпан лимит модели карточек.","Card model quota reached."),
      login_required:tr("Войдите в CLI в настройках модели карточек.","Sign in to the card model’s CLI."),
      not_installed:tr("Проверьте путь к CLI в настройках.","Check the CLI path in settings."),
      model_required:tr("Выберите модель карточек в настройках.","Choose a card model in settings."),
    };
    return reasons[code] || tr("Ответ модели не прошёл проверку.","The model response failed validation.");
  }
  async function follow(data) {
    if (automatic) automatic.hidden=true;
    while (card.isConnected) {
      if (!data) data=await api("card",null,{project,paper:p.id});
      if (!card.isConnected) return;
      const pending=["queued","running"].includes(data.state);
      const ready=data.state==="ready";
      if (data.slides?.length && (!pending || !plans.length)) {
        const lines=data.slides.map(s=>s[lang]);
        if (!valid(lines,ready?5:1)) throw new Error();
        setTag(data.tag);
        sourceKind=data.articleExcerpts?"article":data.sourceKind;
        partial=!ready && !pending;
        provisional=false;
        plans=data.slides;
        slides=lines;
        if (!moved) index=resume;
        custom=false;
        update();
        if (data.image) {
          try { await apply({image:data.image}); } catch { data.photoFailed=true; }
        }
      }
      if (!pending) {
        const missing=data.state==="missing";
        const reason=data.regenerateError || data.error || data.state;
        if (data.regenerateError) status.textContent=issue(reason)+" "+tr("Сохранена прежняя серия.","Previous slides kept.");
        else if (ready && plans.length) status.textContent=data.photoFailed?tr("Показаны схемы вместо фото.","Showing diagrams instead of photos."):"";
        else if (missing) status.textContent=tr("Добавьте текст статьи в её описании.","Add source text in the paper details.");
        else if (data.state==="absent") status.textContent=tr("Предпросмотр","Preview");
        else status.textContent=(partial?tr("Проверено слайдов","Verified slides")+" · "+slides.length+". ":"")+issue(reason);
        if (automatic) {
          automatic.hidden=missing;
          const short=ready && slides.length<10;
          automatic.textContent=short?tr("Расширить серию","Expand slides"):ready?tr("Обновить серию","Regenerate slides"):tr("Создать серию","Generate slides");
          if (ready || data.state==="absent") details.append(automatic);
          else status.after(automatic);
        }
        return;
      }
      status.textContent=data.state==="queued"?tr("Серия в очереди","Guide queued"):tr("Модель создаёт слайды…","Creating slides…");
      await new Promise(resolve=>setTimeout(resolve,2200));
      data=null;
    }
  }
  async function restore() {
    if (p.guide || automatic) await follow();
    if (!window.caches) return;
    const hash=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(key));
    url="/reading-guide/"+Array.from(new Uint8Array(hash),n=>n.toString(16).padStart(2,"0")).join("");
    cache=await caches.open("reading-guides-v1");
    const hit=await cache.match(url);
    if (!hit || !card.isConnected) return;
    const data=await hit.json();
    const source=await api("source",null,{project,paper:p.id});
    if (source.version!==data.version || (plans.length && (data.slides ||
        data.series!==JSON.stringify(slides)))) return;
    await apply(data);
    previous=data;
  }
  restore().catch(()=>{
    if (provisional) {
      status.textContent=tr("Не удалось загрузить сохранённые слайды.","Unable to load saved slides.");
      if (automatic) automatic.hidden=false;
    }
  }).finally(()=>buttons.forEach(b=>b.disabled=false));

  for (const button of buttons) button.onclick=async()=>{
    const kind=button.dataset.generate, text=button.textContent;
    const regenerate=kind==="card" && !!plans.length && !partial;
    if (regenerate && !confirm(tr("Создать новую серию выбранной моделью карточек? Запрос может расходовать лимит. При успехе слайды и фото будут заменены.","Use your selected card model? This may use quota. A successful response replaces existing slides and photos."))) return;
    if (kind==="slides" && custom && !confirm(tr("Заменить подписи и сбросить созданные фото?","Replace captions and reset generated photos?"))) return;
    if (kind==="photos" && !confirm(tr("Передать название и подписи в OpenAI для платной генерации "+slides.length+" фото?","Send title and captions to OpenAI to generate "+slides.length+" photos for a fee?"))) return;
    buttons.forEach(b=>b.disabled=true);
    button.textContent=tr("Генерация…","Generating…");
    try {
      if(kind==="card") {
        await follow(await api("card",{project,paper:p.id,regenerate}));
        return;
      }
      const source=await api("source",null,{project,paper:p.id});
      const result=await api(kind,{project,paper:p.id,...(kind==="photos"?{slides}:{})});
      if(!result[kind==="slides"?"slides":"image"]) throw new Error();
      const data=kind==="slides"?{slides:result.slides,tag:result.tag}:{slides:previous?.slides,tag:previous?.tag,image:result.image};
      data.version=source.version;
      if (plans.length) data.series=JSON.stringify(slides);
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
      if (button.textContent===tr("Генерация…","Generating…")) button.textContent=text;
      buttons.forEach(b=>b.disabled=false);
    }
  };
}

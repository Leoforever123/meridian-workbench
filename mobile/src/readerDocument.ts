import { NEXT_ARTICLE_PULL_PX } from './motion';
import type { Anchor } from './model';

// Only the generated document nonce and numeric view state enter the script.
// Article metadata and translated strings stay in escaped HTML.
export function readerScript(token: string, anchor: Anchor, reduce: boolean, autoImages = false) {
  return `
    const send = (kind, n, y) => window.ReactNativeWebView.postMessage(JSON.stringify({kind,n,y,token:'${token}'}));
    const sections = [...document.querySelectorAll('section')];
    const root = document.documentElement;
    const images = document.querySelectorAll('button[data-image]');
    let observer;
    function requestImage(button) {
      if (button.disabled) return;
      observer?.unobserve(button);
      button.disabled = true;
      button.textContent = document.body.dataset.loading;
      send('image', +button.dataset.image);
    }
    window.setReaderImage = (token, n, uri) => {
      if (token !== '${token}') return;
      const button = images[n];
      if (!button?.disabled || !button.isConnected) return;
      const retry = () => {
        button.disabled = false;
        button.textContent = document.body.dataset.retry + ' · ' + button.dataset.alt;
      };
      if (!uri) return retry();
      const image = document.createElement('img');
      image.alt = button.dataset.alt;
      image.decoding = 'async';
      image.onerror = retry;
      image.onload = () => {
        button.replaceWith(image);
        reportProgress();
      };
      image.src = uri;
    };
    if (${autoImages} && images.length) {
      if ('IntersectionObserver' in window) {
        observer = new IntersectionObserver(entries => {
          for (const entry of entries) if (entry.isIntersecting) requestImage(entry.target);
        }, {rootMargin: '300px'});
        images.forEach(button => observer.observe(button));
      } else images.forEach(requestImage);
    }
    let previous = 0, ready = false, headerInset = 58;
    // RN owns visibility. This inset only maps viewport coordinates to paragraphs.
    window.setReaderInset = inset => {
      headerInset = inset;
      previous = scrollY;
    };
    function reportProgress() {
      const range = root.scrollHeight - innerHeight;
      send('progress', undefined, range <= 0 || scrollY <= 0 ? 0 : Math.min(1,Math.max(0,scrollY / range)));
    }
    document.fonts.ready.then(() => {
      const el = sections[${Number(anchor.index)}];
      if (el) {
        const delta = Math.floor(${Number(anchor.offsetRatio)} * el.offsetHeight);
        scrollTo(0,el.offsetTop + Math.min(el.offsetHeight - 1,Math.max(0,delta)) - 58);
      }
      previous = scrollY;
      ready = true;
      reportProgress();
    });
    addEventListener('resize',reportProgress);
    addEventListener('scroll', () => {
      if (!ready) return;
      reportProgress();
      if ((Math.abs(previous-scrollY)>40 || scrollY<=0) && !getSelection().toString()) {
        const conceal = scrollY>0 && scrollY>previous;
        send(conceal ? 'hide' : 'show');
        previous = scrollY;
      }
      const top = scrollY + headerInset;
      // Binary search keeps long documents from walking every paragraph on every frame.
      let lo=0,hi=sections.length;
      while(lo<hi) {
        const mid=(lo+hi)>>>1, s=sections[mid];
        if(s.offsetTop+s.offsetHeight<=top) lo=mid+1;
        else hi=mid;
      }
      const s=sections[lo];
      if(scrollY<=0) send('top');
      else if(s) send('anchor',lo,Math.min(1,Math.max(0,(top-s.offsetTop)/Math.max(1,s.offsetHeight))));
    });
    document.addEventListener('selectionchange', () => {
      const el=getSelection()?.anchorNode?.parentElement?.closest('section');
      if(el) send('select',+el.dataset.n);
    });
    const footer=document.getElementById('next-article');
    let sent=false;
    function next() {
      if (!footer || sent || getSelection().toString()) return;
      sent=true;
      send('next');
    }
    document.addEventListener('click',e=>{
      const image = e.target.closest('button[data-image]');
      if (image) { requestImage(image); return; }
      if(e.target.closest('#next-article')) { next(); return; }
      const page = e.target.closest('[data-page]');
      if(page) { send('page',+page.dataset.page); return; }
      if(getSelection().toString() || e.target.closest('a')) return;
      previous=scrollY;
      send('toggle');
    });
    if (footer) {
      const hint=footer.querySelector('[data-release]'), idle=hint.textContent;
      const atBottom=()=>scrollY+innerHeight>=root.scrollHeight-6;
      let startX=null, startY, bottomY, armed=false;
      function reset() {
        startX=null;
        armed=false;
        footer.style.transform='';
        hint.textContent=idle;
      }
      document.addEventListener('touchstart',e=>{
        reset();
        if(e.touches.length!==1 || e.target.closest('pre, table, .katex-display, a, button') ||
           getSelection().toString()) return;
        startX=e.touches[0].clientX;
        startY=e.touches[0].clientY;
        bottomY=atBottom() ? startY : null;
      },{passive:true});
      document.addEventListener('touchmove',e=>{
        if(startX===null) return;
        if(e.touches.length!==1 || getSelection().toString()) return reset();
        const {clientX:x,clientY:y}=e.touches[0];
        const dx=Math.abs(x-startX), dy=startY-y;
        // Only touchstart can requalify a horizontal gesture, even if it turns upward.
        if(dx>10 || dx>Math.abs(dy)*0.65) return reset();
        if(!atBottom()) {
          if(bottomY!==null) reset();
          return;
        }
        // Count only the part of the drag after the document reaches the bottom.
        if(bottomY===null) bottomY=y;
        const pull=Math.max(0,Math.min(dy,bottomY-y));
        const vertical=dy>dx*1.6;
        armed=vertical && pull>=${NEXT_ARTICLE_PULL_PX};
        if(vertical && pull>0 && e.cancelable) e.preventDefault();
        if(!${reduce}) footer.style.transform='translateY(-'+Math.min(22,pull*0.23)+'px)';
        hint.textContent=armed ? hint.dataset.release : idle;
      },{passive:false});
      document.addEventListener('touchend',()=>{
        if(armed && atBottom()) next();
        reset();
      });
      document.addEventListener('touchcancel',reset);
    }
  `;
}

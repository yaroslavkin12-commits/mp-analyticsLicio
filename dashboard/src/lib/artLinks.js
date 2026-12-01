import { isWbCabinet } from './cabinets';
import { getSkus } from '../api';

// Артикулы в общих таблицах. Отдельные элементы управления могут выводить
// свои ссылки и кнопки копирования с теми же стилями.
let skus = new Map();
let cab = null;
let observer = null;
let pending = false;
const SKIP = 'input,textarea,select,option,button,a,[contenteditable],.as-pop,.a-ac-item,[data-no-art],.art-cp,svg';

export function wbArticleUrl(sku) {
  return /^[1-9]\d{0,14}$/.test(String(sku ?? '')) ? `https://www.wildberries.ru/catalog/${sku}/detail.aspx` : null;
}

function articleUrl(article) {
  const sku = skus.get(article);
  return isWbCabinet(cab) ? wbArticleUrl(sku) : sku ? `https://www.ozon.ru/product/${sku}/` : null;
}

function enhance(root) {
  if (!skus.size || !root) return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const found = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const t = n.nodeValue.trim();
    if (!skus.has(t)) continue;
    const el = n.parentElement;
    if (!el || el.closest(SKIP)) continue;
    found.push([n, el, t]);
  }
  for (const [n, el, t] of found) {
    const href = articleUrl(t);
    const old = n.nextSibling?.classList?.contains('art-cp-auto') ? n.nextSibling : null;
    el.dataset.art = t;
    el.classList.toggle('art-link', !!href);
    if (href && !el.hasAttribute('title')) {
      el.dataset.artTitle = '';
      el.title = `${t} — открыть карточку на ${isWbCabinet(cab) ? 'Wildberries' : 'Ozon'}`;
    }
    if (href && isWbCabinet(cab) && !el.hasAttribute('tabindex') && !el.hasAttribute('role') && el.matches('span,b,strong,div')) {
      el.dataset.artFocus = '';
      el.tabIndex = 0;
      el.setAttribute('role', 'link');
    }
    if (old) {
      old.dataset.copy = t;
      if (isWbCabinet(cab)) old.setAttribute('aria-label', `Скопировать артикул ${t}`);
      continue;
    }
    const b = document.createElement('span');
    b.className = 'art-cp art-cp-auto';
    b.dataset.copy = t;
    b.title = 'Скопировать артикул';
    b.textContent = '⧉';
    if (isWbCabinet(cab)) {
      b.tabIndex = 0;
      b.setAttribute('role', 'button');
      b.setAttribute('aria-label', `Скопировать артикул ${t}`);
    }
    n.parentNode.insertBefore(b, n.nextSibling);
  }
}

function schedule() {
  if (pending) return;
  pending = true;
  (window.requestIdleCallback || (f => setTimeout(f, 120)))(() => { pending = false; enhance(document.body); }, { timeout: 400 });
}

function onClick(e) {
  const cp = e.target.closest?.('.art-cp');
  if (cp) {
    e.preventDefault(); e.stopPropagation();
    const t = cp.dataset.copy;
    const done = () => {
      cp.textContent = '✓'; cp.classList.add('ok');
      setTimeout(() => { cp.textContent = '⧉'; cp.classList.remove('ok'); }, 900);
    };
    if (navigator.clipboard?.writeText) navigator.clipboard.writeText(t).then(done, () => fallbackCopy(t, done));
    else fallbackCopy(t, done);
    return;
  }
  const el = e.target.closest?.('[data-art]');
  if (!el || e.target !== el || ![...el.childNodes].some(n => n.nodeType === Node.TEXT_NODE && n.nodeValue.trim() === el.dataset.art)) return;
  const href = articleUrl(el.dataset.art);
  if (!href) return;
  e.preventDefault(); e.stopPropagation();
  window.open(href, '_blank', 'noopener');
}
function fallbackCopy(t, done) {
  const ta = document.createElement('textarea');
  ta.value = t; ta.style.position = 'fixed'; ta.style.opacity = '0';
  const focus = document.activeElement;
  document.body.appendChild(ta); ta.select();
  try { if (document.execCommand('copy')) done(); } catch { /* clipboard unavailable */ }
  ta.remove();
  focus?.focus({ preventScroll: true });
}

function onKeyDown(e) {
  const copy = e.target.matches?.('.art-cp[role="button"]');
  if ((e.key === 'Enter' && (copy || e.target.matches?.('[data-art-focus]'))) || (e.key === ' ' && copy)) {
    e.preventDefault();
    e.target.click();
  }
}

export function initArtLinks(cabinet) {
  if (cabinet === cab) return;
  cab = cabinet;
  skus = new Map();
  document.querySelectorAll('.art-cp-auto').forEach(el => el.remove());
  document.querySelectorAll('[data-art]').forEach(el => {
    delete el.dataset.art;
    el.classList.remove('art-link');
    if (el.hasAttribute('data-art-title')) {
      delete el.dataset.artTitle;
      el.removeAttribute('title');
    }
    if (el.hasAttribute('data-art-focus')) {
      delete el.dataset.artFocus;
      el.removeAttribute('tabindex');
      el.removeAttribute('role');
    }
  });
  getSkus(cabinet).then(r => {
    if (cab !== cabinet) return;
    skus = new Map(Object.entries(r.data.data || {}));
    schedule();
  }).catch(() => {});
  if (!observer) {
    observer = new MutationObserver(schedule);
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    document.addEventListener('click', onClick, true);
    document.addEventListener('keydown', onKeyDown);
  }
}

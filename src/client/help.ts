// Help & guide (/help): a static page. Search the answers, print the volunteer pages, bring the tips back.

import './base.css';
import './help.css';
import { $, themeSwitch, toast } from './lib';

themeSwitch($('#theme'));

// Narrow "What to do if…" to the answers with the typed words.
const box = $<HTMLInputElement>('#faq-q');
box.addEventListener('input', () => {
  const words = box.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  let shown = 0;
  for (const d of document.querySelectorAll<HTMLDetailsElement>('#faq details')) {
    const text = (d.textContent ?? '').toLowerCase();
    const hit = words.every((w) => text.includes(w));
    d.hidden = !hit;
    if (hit) shown++;
    d.open = hit && words.length > 0 && shown <= 3;
  }
  $('#faq-none').hidden = shown > 0;
});

// Only the Scanner and Help desk pages, one sheet each, to hand out.
$('#print-vol').addEventListener('click', () => {
  document.body.classList.add('print-vol');
  print();
});
addEventListener('afterprint', () => document.body.classList.remove('print-vol'));

$('#tips-again').addEventListener('click', () => {
  try {
    localStorage.removeItem('pv_tips');
  } catch {
    /* storage blocked: tips never hid */
  }
  toast('The tips will show again on each page', 'ok');
});

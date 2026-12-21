// Chatbot widget: posts to /api/chat, renders the JSON cards. The chatbot never
// quotes individual reviews and only reports aggregated approved-review scores
// with their counts (the server enforces this; this script only renders them).
(function () {
  const toggle = document.getElementById('chat-toggle');
  const panel = document.getElementById('chat-panel');
  const log = document.getElementById('chat-log');
  const form = document.getElementById('chat-form');
  const input = document.getElementById('chat-input');
  if (!toggle || !panel) return;
  let greeted = false;
  // Keep the fixed "Ask" button off the hero search box (Dec 7, 2026):
  // on phones the search can sit at the viewport bottom, under the
  // button. Hide the button while the hero search overlaps its zone.
  const heroSearch = document.querySelector('.hero-search');
  const widget = document.getElementById('chat-widget');
  const updateChatClearance = () => {
    if (!heroSearch || !widget) return;
    const r = heroSearch.getBoundingClientRect();
    const overlaps = r.bottom > window.innerHeight - 96 && r.top < window.innerHeight;
    widget.classList.toggle('chat-hidden', overlaps && panel.hidden);
  };
  // U-9: hide Ask while keyboard open or a field has focus.
  const syncKeyboard = () => {
    if (!widget) return;
    const vv = window.visualViewport;
    const shrunk = vv && vv.height < window.innerHeight * 0.75;
    const ae = document.activeElement;
    const typing = ae && (ae.tagName === 'TEXTAREA' || (ae.tagName === 'INPUT' && !/^(checkbox|radio|submit|button)$/.test(ae.type || 'text')));
    widget.classList.toggle('keyboard-open', Boolean(shrunk || typing) && panel.hidden);
  };
  if (window.visualViewport) window.visualViewport.addEventListener('resize', syncKeyboard);
  document.addEventListener('focusin', syncKeyboard);
  document.addEventListener('focusout', () => setTimeout(syncKeyboard, 50));
  if (heroSearch && widget) {
    window.addEventListener('scroll', updateChatClearance, { passive: true });
    window.addEventListener('resize', updateChatClearance);
    updateChatClearance();
  }
  function setOpen(open) {
    panel.hidden = !open;
    updateChatClearance();
    toggle.setAttribute('aria-expanded', String(open));
    if (open) {
      if (!greeted) {
        greeted = true;
        log.insertAdjacentHTML('beforeend', '<div class="msg">Hi. Ask me about a priest by name, a parish, or a place (try "top rated priest in Erie" or "how many priests in Erie"), or ask for a quick Mass, a great homily, or a lovable priest. I only use approved-review averages, with review counts.</div>');
      }
      input.focus();
    }
  }
  toggle.addEventListener('click', () => { setOpen(panel.hidden); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !panel.hidden) { setOpen(false); toggle.focus(); }
  });
  // Demo port Dec 17: Reset/Close, chips collapse after first message.
  const starters = document.getElementById('chat-starters');
  const resetBtn = document.getElementById('chat-reset');
  const closeBtn = document.getElementById('chat-close');
  if (closeBtn) closeBtn.addEventListener('click', () => { setOpen(false); toggle.focus(); });
  if (resetBtn) resetBtn.addEventListener('click', () => {
    log.innerHTML = '';
    greeted = false;
    if (starters) starters.hidden = false;
    setOpen(true);
  });
  if (starters) starters.addEventListener('click', (e) => {
    const chip = e.target.closest('.chat-chip');
    if (chip) ask(chip.textContent.trim());
  });
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const message = input.value.trim();
    if (!message) return;
    input.value = '';
    ask(message);
  });
  let asking=0;
  async function ask(message){if(asking)return;asking=1;log.setAttribute('aria-busy','true');try{await askInner(message)}finally{asking=0;log.removeAttribute('aria-busy')}}
  async function askInner(message) {
    if (typeof gtag === 'function') gtag('event', 'chat_question', { event_category: 'engagement' });
    if (starters) starters.hidden = true;
    log.insertAdjacentHTML('beforeend', `<div class="msg"><strong>You:</strong> ${escapeHtml(message)}</div>`);
    log.insertAdjacentHTML('beforeend', `<div class="msg" id="chat-wait" aria-hidden="true">Thinking…</div>`);
    try {
      const res = await fetch('/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message }) });
      const data = await res.json();
      document.getElementById('chat-wait')?.remove();
      let html = `<div class="msg">${escapeHtml(data.text || '')}</div>`;
      (data.cards || []).forEach((c) => {
        html += `<div class="chat-card"><a href="${escapeHtml(c.url)}">${escapeHtml(c.name)}</a><br>${escapeHtml(c.assignment)}<br>${escapeHtml(c.ratedText)}${c.verified ? '<br><em>Assignment verified</em>' : ''}${c.userAdded ? '<br><em>Community-added profile</em>' : ''}</div>`;
      });
      const addLink = safeAddLink(data.addLink);
      if (addLink) html += `<div class="msg"><a href="${escapeHtml(addLink)}">Add this priest</a></div>`;
      log.insertAdjacentHTML('beforeend', html);
    } catch (err) {
      document.getElementById('chat-wait')?.remove();
      log.insertAdjacentHTML('beforeend', '<div class="msg">Sorry, that search failed. Please try again, or use Browse in the navigation.</div>');
    }
    log.scrollTop = log.scrollHeight;
  }
  function escapeHtml(s) { return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
  // P1-12: addLink is rendered into innerHTML, so accept only a plain
  // same-origin path. Anything else (javascript:, //host, quotes,
  // angle brackets, whitespace, backslashes) renders no link at all.
  function safeAddLink(v) {
    if (typeof v !== 'string') return null;
    if (!/^\/(?![/\\])[^\s"'<>\\]*$/.test(v)) return null;
    return v;
  }
})();

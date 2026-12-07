// Bind the verified offsets to text nodes without changing React's message subtree.
export function sourceQuoteRange(element, original, source, quote) {
  if (!quote || typeof original !== 'string' || !Number.isSafeInteger(source.start) || source.start < 0 ||
      source.end !== source.start + quote.length || original.slice(source.start, source.end) !== quote) return
  const doc = element.ownerDocument
  const walker = doc.createTreeWalker(element, doc.defaultView.NodeFilter.SHOW_TEXT)
  const nodes = []
  let text = ''
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const hidden = node.parentElement?.closest('button,[hidden],[aria-hidden="true"],script,style')
    if (!node.data || (hidden && element.contains(hidden))) continue
    nodes.push({ node, start: text.length })
    text += node.data
  }
  function unique(value, excerpt) {
    const first = value.indexOf(excerpt)
    return first >= 0 && value.indexOf(excerpt, first + 1) < 0 ? first : -1
  }
  // A full-text alignment disambiguates repeated occurrences. If the host
  // transformed the display, only a quote unique in both texts can stand alone.
  const full = unique(text, original)
  const start = full >= 0 ? full + source.start : unique(original, quote) < 0 ? -1 : unique(text, quote)
  if (start < 0) return
  const end = start + quote.length
  const first = nodes.findLast(part => part.start <= start)
  const last = nodes.findLast(part => part.start < end)
  if (!first || !last) return
  const range = doc.createRange()
  range.setStart(first.node, start - first.start)
  range.setEnd(last.node, end - last.start)
  return range.toString() === quote ? range : undefined
}

export function createSourceNavigation(ctx, t) {
  let active
  let clearFeedback
  ctx.effect(() => {
    const style = document.createElement('style')
    style.textContent = `
      [data-memory-source-target] {
        outline: 2px solid var(--dsw-alias-accent, #8371b5);
        outline-offset: 3px; border-radius: 5px;
      }
      ::highlight(dsh-memory-bond-source-quote) {
        background-color:#ffdf75;color:#29220c;text-decoration:underline;
      }
      [data-memory-source-status] {
        position:fixed;inset-inline-start:50%;inset-block-end:24px;transform:translateX(-50%);
        width:max-content;max-width:min(80vw,36rem);padding:8px 14px;border-radius:8px;
        z-index:10000;pointer-events:none;background:var(--dsw-alias-label-primary,#29262e);
        color:var(--dsw-alias-background-primary,#fff);font:inherit;font-size:13px;
      }`
    document.head.append(style)
    return () => { active?.abort(); clearFeedback?.(); style.remove() }
  })

  function feedback(container, text, element, seq, range) {
    clearFeedback?.()
    const notice = document.createElement('div')
    notice.setAttribute('role', 'status')
    notice.setAttribute('data-memory-source-status', '')
    container.append(notice)
    notice.textContent = text
    const clearTabIndex = element && !element.hasAttribute('tabindex')
    let stopPlacement
    if (element) {
      if (clearTabIndex) element.tabIndex = -1
      element.setAttribute('data-memory-source-target', String(seq))
      element.focus({ preventScroll: true })
      if (range && globalThis.Highlight && CSS.highlights)
        CSS.highlights.set('dsh-memory-bond-source-quote', new Highlight(range))
      function center() {
        element.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' })
        if (!range) return
        // The outer workspace pane can own the scroll instead of the chat list.
        // Overflow-hidden panes can also have a programmatically restored position.
        for (let parent = element; parent; parent = parent.parentElement) {
          if (parent.scrollHeight <= parent.clientHeight || (!parent.scrollTop &&
              !/auto|scroll|overlay|hidden/u.test(getComputedStyle(parent).overflowY))) continue
          const viewport = parent.getBoundingClientRect()
          const box = range.getBoundingClientRect()
          if (box.height && parent.clientHeight)
            parent.scrollBy({ top: box.top - viewport.top - parent.clientTop +
              (Math.min(box.height, parent.clientHeight) - parent.clientHeight) / 2, behavior: 'instant' })
        }
      }
      center()
      // Workspace selection restores its own scroll position after the chat mounts.
      // Realign only if that later layout moved the source out of view. Stop as
      // soon as the reader starts navigating so follow-up corrections never fight them.
      const settle = new AbortController()
      let frame
      const check = () => {
        frame = undefined
        if (!element.isConnected || !container.getClientRects().length) return
        const box = (range ?? element).getBoundingClientRect()
        const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
        if (!hit || !element.contains(hit)) center()
      }
      const schedule = () => { frame ??= requestAnimationFrame(check) }
      const stop = () => settle.abort()
      for (const event of ['pointerdown', 'wheel', 'keydown'])
        document.addEventListener(event, stop, { capture: true, passive: true, signal: settle.signal })
      document.addEventListener('scroll', schedule, { capture: true, passive: true, signal: settle.signal })
      const observer = new ResizeObserver(schedule)
      observer.observe(container)
      const deadline = setTimeout(stop, 2000)
      settle.signal.addEventListener('abort', () => { clearTimeout(deadline); cancelAnimationFrame(frame); observer.disconnect() })
      schedule()
      stopPlacement = stop
    }
    const timer = setTimeout(() => clearFeedback?.(), 5000)
    clearFeedback = () => {
      clearTimeout(timer)
      stopPlacement?.()
      notice.remove()
      CSS.highlights?.delete('dsh-memory-bond-source-quote')
      element?.removeAttribute('data-memory-source-target')
      if (clearTabIndex) element.removeAttribute('tabindex')
      clearFeedback = undefined
    }
  }

  // The Workspace changes asynchronously. React may also publish a newly loaded
  // event window between frames, or unfold a formerly hidden source on beforematch.
  function rendered(find, signal) {
    if (signal.aborted) return Promise.resolve()
    return new Promise(resolve => {
      let frame
      function finish(value) {
        clearTimeout(timeout)
        cancelAnimationFrame(frame)
        observer.disconnect()
        signal.removeEventListener('abort', cancel)
        resolve(value)
      }
      const cancel = () => finish()
      const check = () => {
        frame = undefined
        const result = find()
        if (result) finish(result)
      }
      const observer = new MutationObserver(() => { frame ??= requestAnimationFrame(check) })
      const timeout = setTimeout(cancel, 3500)
      observer.observe(document.body, { childList: true, subtree: true, attributes: true,
        attributeFilter: ['hidden', 'open', 'data-chat-node-key', 'data-conversation-session'] })
      signal.addEventListener('abort', cancel, { once: true })
      frame = requestAnimationFrame(check)
    })
  }

  async function locate(source, quote, chat, signal) {
    return ctx.sessions.using(source.session_id, { source: 'memoryBondSource', signal }, async reference => {
      const binding = reference.binding
      if (binding.sessionId !== source.session_id) return
      const projection = ctx.uiConversation.binding(binding).target('chat')
      const stop = projection.subscribe(() => {})
      try {
        // The host pages backwards to this durable event, including earlier turns.
        // A cancelled waiter can release its reference while shared paging completes.
        await new Promise((resolve, reject) => {
          if (signal.aborted) return resolve()
          const cancel = () => resolve()
          signal.addEventListener('abort', cancel, { once: true })
          Promise.resolve().then(() => binding.session.loadThrough(source.seq)).then(resolve, reject)
            .finally(() => signal.removeEventListener('abort', cancel))
        })
        if (signal.aborted) return
        let node
        const revealing = new WeakSet()
        return await rendered(() => {
          const container = chat()
          if (!container) return
          node ??= projection.getSnapshot()?.nodes?.values().find(candidate =>
            candidate.anchorSeq === source.seq && ['user', 'steering', 'question-reply'].includes(candidate.kind))
          if (!node) return
          const seat = container.querySelector('[data-chat-node-key="' + CSS.escape(node.key) + '"]')
          if (!seat) return
          const element = seat.querySelector('[data-message-bubble], [data-question-reply]') ?? seat
          // DSH's searchable folds handle beforematch by changing their own React state.
          for (let parent = element; parent && parent !== container; parent = parent.parentElement) {
            if (parent.getAttribute('hidden') === 'until-found') {
              if (!revealing.has(parent)) {
                revealing.add(parent)
                parent.dispatchEvent(new Event('beforematch'))
              }
              return
            }
          }
          if (!element.getBoundingClientRect().height) return
          const original = node.data?.content?.filter(block => block.type === 'text').map(block => block.text).join('\n')
          return { container, element, range: sourceQuoteRange(element, original, source, quote) }
        }, signal)
      } finally { stop() }
    })
  }

  return function openSource(source, quote) {
    active?.abort()
    clearFeedback?.()
    const id = source.session_id
    ctx.uiWorkspace.openSession(id)
    const controller = new AbortController()
    active = controller
    const signal = controller.signal
    // A later choice or manual navigation takes precedence over pending focus/scroll.
    const cancel = () => controller.abort()
    for (const event of ['pointerdown', 'keydown', 'wheel'])
      document.addEventListener(event, cancel, { once: true, capture: true, passive: true, signal })
    const chat = () => Array.from(document.querySelectorAll('[data-conversation-session="' + CSS.escape(id) + '"]'))
      .find(element => element.getClientRects().length && !element.closest('[hidden]'))

    async function reveal() {
      let hit
      try { hit = await locate(source, quote, chat, signal) } catch { /* Fall back to the verified conversation. */ }
      if (signal.aborted) return
      if (hit) {
        feedback(hit.container, t('source.located', { turn: source.turn }), hit.element, source.seq, hit.range)
        return
      }
      const container = await rendered(chat, signal)
      if (signal.aborted) return
      if (container) {
        const turn = container.querySelector('[data-chat-turn="' + CSS.escape(String(source.turn)) + '"]')
        turn?.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' })
        feedback(container, t('source.locateFallback', { turn: source.turn }))
      } else feedback(document.body, t('source.openFailed'))
    }
    return reveal().finally(() => {
      controller.abort()
      if (active === controller) active = undefined
    })
  }
}

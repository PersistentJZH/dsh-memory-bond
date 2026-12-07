// DSH renders absolute Markdown destinations as native anchors. A private,
// inert address carries the reference through its renderer without encoding
// the session ID, the quote, a filesystem path, or an external destination.
export function registerAnswerCitations(ctx, t, controllerFor, openSource, sourceLinkState, subscribeSourceLinks) {
  const prefix = 'about:blank#dsh-memory-source-'
  const format = /^about:blank#dsh-memory-source-[0-9a-f]{10}$/u
  const selector = 'a[href^="' + prefix + '"],a[data-memory-citation-inactive],a[data-memory-answer-citation]'
  const seatSelector = '[data-chat-node-key]'
  function owner(anchor) {
    const seat = anchor.closest(seatSelector)
    const sessionId = seat?.closest('[data-conversation-session]')?.getAttribute('data-conversation-session')
    if (sessionId && seat.getAttribute('data-chat-flow-kind') === 'assistant-step' &&
        anchor.closest('[data-text-interaction-source]') &&
        !anchor.closest('[data-streaming],[data-chat-group-part="reasoning"],[data-variant="think"],pre,code'))
      return { seat, sessionId, key: seat.getAttribute('data-chat-node-key') }
  }

  ctx.effect(() => {
    const known = new WeakMap()
    const groups = new Map()
    let opening
    let notice
    let timer
    const style = document.createElement('style')
    style.textContent = `
      a:is([href^="${prefix}"],[data-memory-citation-inactive]) {border:0!important;margin:0!important;padding:0!important}
      a:is([href^="${prefix}"],[data-memory-citation-inactive]) > svg:first-child[class*="_linkIcon_"] {display:none!important}
      a[data-memory-citation-inactive],a[href^="${prefix}"]:not([data-memory-answer-citation]) {
        color:inherit!important;text-decoration:none!important;cursor:text!important}
      a[data-memory-answer-citation] {cursor:pointer;text-decoration:underline!important;text-underline-offset:.16em}
      a[data-memory-answer-citation]:focus-visible {outline:2px solid currentColor;outline-offset:2px}`
    document.head.append(style)
    function present(anchor, target, enabled) {
      if (enabled) {
        anchor.removeAttribute('data-memory-citation-inactive')
        anchor.setAttribute('data-memory-answer-citation', '')
        if (anchor.getAttribute('href') !== target) anchor.setAttribute('href', target)
      } else {
        // Keep the public opaque destination across a host client hot reload.
        // Without href the native element is plain text, including to the Tab key.
        anchor.setAttribute('data-memory-citation-inactive', target)
        anchor.removeAttribute('data-memory-answer-citation')
        if (anchor.hasAttribute('href')) anchor.removeAttribute('href')
      }
    }
    function itemFor(sources, target) {
      const matches = sources.filter(row => row.citationTarget === target)
      if (matches.length !== 1) return
      const row = matches[0]
      if (row.evidence === 'verified_user_quote' && row.quote && typeof row.source?.session_id === 'string' &&
          Number.isSafeInteger(row.source.seq) && row.source.seq >= 0 && sourceLinkState(row.source.session_id) === 'available')
        return row
    }
    function paint(group) {
      for (const anchor of group.anchors) {
        const target = known.get(anchor).target
        present(anchor, target, !!itemFor(group.sources, target))
      }
    }
    function refresh(group) {
      const view = group.ctl.getSnapshot()
      const previous = group.view
      if (previous && previous.ready === view.ready && previous.context === view.context &&
          previous.memoryEnabled === view.memoryEnabled && previous.version === view.version && previous.lease === view.lease) return
      group.view = view
      group.request?.abort()
      group.sources = []
      paint(group)
      if (!view.ready || !view.context || !view.memoryEnabled) return
      const request = new AbortController()
      group.request = request
      const signal = request.signal
      async function read() {
        // The anchorSeq is often a streaming delta. Only the settled native
        // assistant message's finalNode.seq identifies the answer to the RPC.
        const seq = await ctx.sessions.using(group.sessionId, { source:'memoryBondAnswerCitation', signal }, ref => {
          if (ref.binding.sessionId !== group.sessionId) return
          const projection = ctx.uiConversation.binding(ref.binding).target('chat')
          const stop = projection.subscribe(() => {})
          try {
            const node = projection.getSnapshot()?.nodes.get(group.key)
            if (node?.kind === 'assistant-step' && node.data.status === 'settled' && node.data.finalNode?.messageId !== undefined)
              return node.data.finalNode.seq
          } finally { stop() }
        })
        if (signal.aborted || !Number.isSafeInteger(seq) || seq < 0) return
        const { sources } = await group.ctl.call('answer-sources', {answerSeq:seq, expectedContext:view.context}, signal)
        if (signal.aborted) return
        group.seq = seq
        group.sources = sources
        paint(group)
      }
      void read().catch(() => {}) // A disconnected or unreadable source stays ordinary text.
    }
    function remove(group) {
      group.request?.abort()
      group.stop?.()
      groups.delete(group.seat)
    }
    function inspect(anchor) {
      const href = anchor.getAttribute('href')
      let record = known.get(anchor)
      const target = href ?? anchor.getAttribute('data-memory-citation-inactive') ?? record?.target
      const location = target && format.test(target) && owner(anchor)
      const old = record?.group
      if (old && (old.seat !== location?.seat || old.sessionId !== location?.sessionId || old.key !== location?.key)) {
        old.anchors.delete(anchor)
        if (!old.anchors.size) remove(old)
        record.group = undefined
      }
      // React may have reused the same anchor for an ordinary, unrelated URL.
      if (!target?.startsWith(prefix)) {
        anchor.removeAttribute('data-memory-citation-inactive')
        anchor.removeAttribute('data-memory-answer-citation')
        known.delete(anchor)
        return
      }
      if (!record) { record = {}; known.set(anchor, record) }
      record.target = target
      if (!location) { present(anchor, target, false); return }
      let group = groups.get(location.seat)
      if (!group) {
        group = {...location, ctl:controllerFor(location.sessionId), anchors:new Set(), sources:[]}
        groups.set(location.seat, group)
      }
      record.group = group
      group.anchors.add(anchor)
      present(anchor, target, !!itemFor(group.sources, target))
      if (!group.stop) {
        group.stop = group.ctl.subscribe(() => refresh(group))
        refresh(group)
      }
    }
    function scan(element) {
      if (element.nodeType !== 1) return
      if (element.matches(selector)) inspect(element)
      for (const anchor of element.querySelectorAll(selector)) inspect(anchor)
    }
    const observer = new MutationObserver(changes => {
      let removed = false
      for (const change of changes) {
        if (change.type === 'attributes') scan(change.target)
        else {
          for (const node of change.addedNodes) scan(node)
          if (!removed) removed = Array.from(change.removedNodes).some(node => node.nodeType === 1)
        }
      }
      if (removed) for (const group of groups.values()) {
        for (const anchor of group.anchors) if (!group.seat.contains(anchor) || !anchor.isConnected) {
          group.anchors.delete(anchor)
          known.get(anchor).group = undefined
          present(anchor, known.get(anchor).target, false)
        }
        if (!group.anchors.size) remove(group)
      }
    })
    observer.observe(document.body, {childList:true, subtree:true, attributes:true,
      attributeFilter:['href','data-chat-node-key','data-chat-flow-kind','data-chat-group-part','data-conversation-session',
        'data-streaming','data-text-interaction-source']})
    scan(document.body)
    const unsubscribe = subscribeSourceLinks(() => { for (const group of groups.values()) paint(group) })
    function unavailable(anchor) {
      if (!anchor.isConnected) return
      clearTimeout(timer)
      notice?.remove()
      notice = document.createElement('div')
      notice.setAttribute('role', 'status')
      notice.setAttribute('data-memory-source-status', '')
      document.body.append(notice)
      notice.textContent = t('source.conversationUnavailable')
      timer = setTimeout(() => notice?.remove(), 4000)
    }
    async function activate(anchor, record, original) {
      opening?.abort()
      const request = new AbortController()
      opening = request
      const {group, target} = record
      const context = group.view.context
      const authorization = group.request
      try {
        const {sources} = await group.ctl.call('answer-sources', {answerSeq:group.seq, expectedContext:context}, request.signal)
        const location = owner(anchor)
        if (request.signal.aborted || !anchor.isConnected || known.get(anchor)?.group !== group ||
            record.target !== target || location?.seat !== group.seat || location.key !== group.key ||
            location.sessionId !== group.sessionId || authorization !== group.request || authorization.signal.aborted) return
        const fresh = itemFor(sources, target)
        if (!fresh || !itemFor(group.sources, target) || fresh.id !== original.id || fresh.rev !== original.rev ||
            fresh.scope !== original.scope || fresh.quote !== original.quote || fresh.source.session_id !== original.source.session_id ||
            fresh.source.seq !== original.source.seq || fresh.source.start !== original.source.start ||
            fresh.source.end !== original.source.end || fresh.source.turn !== original.source.turn) {
          group.sources = sources
          paint(group)
          unavailable(anchor)
          return
        }
        await openSource(fresh.source, fresh.quote)
      } catch { if (!request.signal.aborted) unavailable(anchor) }
    }
    function intercept(event) {
      const anchor = event.target?.closest?.(selector)
      if (!anchor) return
      // Also block the browser's default action in the short interval before
      // the observer has inspected an inserted or recycled native link.
      event.preventDefault()
      event.stopImmediatePropagation()
      if (event.type !== 'click' || event.button !== 0 || !anchor.hasAttribute('data-memory-answer-citation')) return
      const record = known.get(anchor)
      const source = record?.group && itemFor(record.group.sources, record.target)
      if (source && anchor.getAttribute('href') === record.target) void activate(anchor, record, source)
    }
    const events = ['click','auxclick','contextmenu','dragstart']
    for (const type of events) document.addEventListener(type, intercept, true)
    return () => {
      observer.disconnect()
      unsubscribe()
      opening?.abort()
      for (const group of groups.values()) {
        for (const anchor of group.anchors) present(anchor, known.get(anchor).target, false)
        remove(group)
      }
      for (const type of events) document.removeEventListener(type, intercept, true)
      clearTimeout(timer)
      notice?.remove()
      style.remove()
    }
  })
}

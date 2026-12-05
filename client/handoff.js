// Embedded in the single DSH browser bundle by build-client.mjs.
export function registerHandoffs(ctx, React, controllerFor, t, uiError, sourceLinkState, subscribeSourceLinks) {
  const h = React.createElement
  const {useEffect, useRef, useState, useSyncExternalStore} = React
  let opened = null, generation = 0
  const listeners = new Set()
  function subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) }
  function open(request) {
    opened = request
    for (const notify of listeners) notify()
  }
  function changed() { generation++; open(opened) }
  function button(key, onClick, options = {}) {
    return h('button', {type:'button', onClick, ...options}, t(key))
  }
  const style = document.createElement('style')
  style.textContent = `
    .bond-handoff-dialog {color:var(--dsw-alias-label-primary,CanvasText);background:var(--dsw-alias-bg-l1,Canvas);
      font:inherit;border:1px solid var(--dsw-alias-border-l2,GrayText);border-radius:14px;padding:0;
      width:min(35rem,calc(100% - 28px));max-height:85dvh;box-shadow:0 12px 44px #0002;overflow:auto}
    .bond-handoff-dialog::backdrop {background:#17182138}
    .bond-handoff-dialog header,.bond-handoff-body {padding:15px 20px}
    .bond-handoff-dialog header,.bond-handoff-actions {display:flex;align-items:center;gap:8px;flex-wrap:wrap}
    .bond-handoff-dialog header {justify-content:space-between;border-bottom:1px solid var(--dsw-alias-border-l1,GrayText)}
    .bond-handoff-dialog h2,.bond-handoff-dialog h3,.bond-handoff-dialog p {margin:0}
    .bond-handoff-dialog h2 {font-size:1.08rem;font-weight:600;line-height:1.4}
    .bond-handoff-body,.bond-handoff-field,.bond-handoff-agreements,.bond-handoff-list {display:grid;gap:10px;min-width:0}
    .bond-handoff-field,.bond-handoff-agreements {gap:4px}
    .bond-handoff-dialog .bond-handoff-secondary {color:var(--dsw-alias-label-secondary,GrayText);font-size:.88em}
    .bond-handoff-dialog input:not([type=checkbox]),.bond-handoff-dialog textarea,.bond-handoff-dialog select {
      box-sizing:border-box;width:100%;min-width:0;color:inherit;background:var(--dsw-alias-bg-l1,Canvas);
      border:1px solid var(--dsw-alias-border-l2,GrayText);border-radius:6px;padding:6px 8px;font:inherit}
    .bond-handoff-dialog textarea {resize:vertical}
    .bond-handoff-dialog button,.bond-handoff-resume {border:1px solid var(--dsw-alias-border-l2,GrayText);border-radius:6px;
      color:inherit;background:transparent;padding:5px 9px;font:inherit;cursor:pointer}
    .bond-handoff-dialog button:disabled {cursor:default;opacity:.55}
    .bond-handoff-dialog button.bond-handoff-primary {background:var(--dsw-alias-label-primary,CanvasText);color:var(--dsw-alias-bg-l1,Canvas)}
    .bond-handoff-dialog :where(code,pre,p,label,button) {overflow-wrap:anywhere}
    .bond-handoff-dialog pre {white-space:pre-wrap;font-size:.88em;margin:0;padding:8px;background:var(--dsw-alias-bg-l2,ButtonFace);border-radius:6px}
    .bond-handoff-dialog .bond-handoff-warning {border-inline-start:3px solid var(--dsw-alias-state-warning-primary,DarkOrange);padding-inline-start:9px}
    .bond-handoff-dialog .bond-handoff-actions {margin-top:5px}
    .bond-handoff-dialog .bond-handoff-list button {text-align:start}
    .bond-handoff-resume {font-size:.88em}
  `
  ctx.effect(() => { document.head.appendChild(style); return () => style.remove() })
  ctx.effect(() => ctx.contextMenus.register({
    id:'dsh-memory-bond.handoff', target:'sessionHeader', order:350, observe:() => [ctx.locale, ctx.sessions.list],
    resolve:({sessionId}) => {
      const session = ctx.sessions.list.getSnapshot().byId[sessionId]
      if (!session || session.origin === 'subagent') return []
      return [{id:'handoff', label:t('handoff.menu'), run:() => open({sessionId, page:'draft'})}]
    },
  }))

  const positionText = pos => [pos.branch, pos.commit?.slice(0, 12)].filter(Boolean).join(' @ ') || t('handoff.noCommit')
  const activeWorkspace = id => ctx.workspaces.list.getSnapshot().items.find(w => w.sessionIds.includes(id))
  function ResumeHint({sessionId}) {
    const version = useSyncExternalStore(subscribe, () => generation)
    const [found, setFound] = useState(null)
    useEffect(() => {
      const abort = new AbortController()
      controllerFor(sessionId).call('handoff-list', {}, abort.signal).then(({cards}) => {
        if (!abort.signal.aborted) setFound(cards.length ? sessionId : null)
      }).catch(() => { if (!abort.signal.aborted) setFound(null) })
      return () => abort.abort()
    }, [sessionId, version])
    return found === sessionId ? button('handoff.choose', () => open({sessionId, page:'list'}), {
      className:'bond-handoff-resume','data-handoff-resume':true}) : null
  }
  function Surface({sessionId}) {
    const request = useSyncExternalStore(subscribe, () => opened)
    return request?.sessionId === sessionId ? h(Dialog, {key:sessionId, sessionId, request}) : null
  }
  for (const [name, id, component] of [
    ['conversation.input.dock','dsh-memory-bond/handoff-dialog',Surface],
    ['conversation.hero.options','dsh-memory-bond/handoff-picker',ResumeHint],
  ]) ctx.slots.inject(name, () => ctx.slots.register({name, id, locale:'dsh-memory-bond', inject:sessionId => ({sessionId})}, component))

  function Dialog({sessionId, request}) {
    const ctl = controllerFor(sessionId)
    const dialog = useRef(null), pending = useRef(null)
    const [data, setData] = useState(null), [notes,setNotes] = useState(null)
    const [selected,setSelected] = useState([]), [checkSeq,setCheckSeq] = useState(null)
    const [busy,setBusy] = useState(false), [error,setError] = useState(''), [copied,setCopied] = useState(false)
    const [manualCopy,setManualCopy] = useState('')
    const manual = useRef(null)
    const current = useSyncExternalStore(ctl.subscribe, ctl.getSnapshot)
    const sameContext = (a,b) => a && b && a.projectKey === b.projectKey && a.root === b.root && a.cwd === b.cwd
    const target = current.ready && current.memoryEnabled && current.context
    const visible = data && sameContext(data.context, target) ? data : null
    const availability = useSyncExternalStore(subscribeSourceLinks, () => visible?.card ? sourceLinkState(visible.card.session) : 'unavailable')
    function close() { open(null) }
    useEffect(() => {
      const node = dialog.current
      node.showModal()
      return () => { node.close(); pending.current?.abort() }
    }, [])
    useEffect(() => { if (manualCopy) manual.current?.select() }, [manualCopy])
    async function run(work) {
      pending.current?.abort()
      const op = new AbortController()
      pending.current = op
      setBusy(true); setError(''); setCopied(false); setManualCopy('')
      try { await work(op.signal) }
      catch (e) { if (!op.signal.aborted) setError(uiError(e)) }
      finally { if (!op.signal.aborted) setBusy(false) }
    }
    function rpc(method, args, context, signal) {
      return ctl.call('handoff-' + method, {...args, language:t('language'), expectedContext:context}, signal)
    }
    async function show(page, context, signal, id, keepEdits = false) {
      const result = await rpc(page === 'card' ? 'read' : page, id ? {id} : {}, context, signal)
      if (signal.aborted) return
      if (page === 'draft') {
        if (!keepEdits) setNotes(result.notes)
        setCheckSeq(result.checkSeq); setSelected([])
      }
      setData({page, context, ...result})
    }
    useEffect(() => {
      setData(null)
      setNotes(null); setSelected([]); setError(''); setBusy(false)
      if (!target?.projectKey) return
      void run(signal => show(request.page, target, signal, request.id))
      return () => pending.current?.abort()
    }, [request, target?.root, target?.cwd, target?.projectKey, current.memoryEnabled])
    const navigate = (page, id) => run(signal => show(page, target, signal, id))
    const disabled = busy || !visible
    const readOnly = current.context?.readOnly === true
    const primary = {className:'bond-handoff-primary', disabled}
    function save() {
      return run(async signal => {
        const {id} = await rpc('save', {id:data.id, basis:data.basis, notes, checkSeq, agreements:selected}, data.context, signal)
        if (signal.aborted) return
        changed()
        await show('card', data.context, signal, id)
      })
    }
    function copy() {
      return run(async signal => {
        const result = await rpc('read', {id:data.card.id}, data.context, signal)
        if (signal.aborted) return
        try { await navigator.clipboard.writeText(result.text); if (!signal.aborted) setCopied(true) }
        catch { if (!signal.aborted) setManualCopy(result.text) }
      })
    }
    function resume() {
      return run(async signal => {
        const {text} = await rpc('input', {id:data.card.id, position:data.position, acceptDiff:data.mismatch}, data.context, signal)
        if (signal.aborted) return
        const binding = ctx.sessions.binding(sessionId)
        const outcome = binding && ctx.conversation.input.requestDraftInitialization(binding, {prompt:text, whenDraftExists:'keep'})
        if (outcome !== 'applied') throw Object.assign(Error(), {code:'handoff_draft_busy'})
        close()
      })
    }
    function newChat() {
      return run(async signal => {
        const items = ctx.workspaces.list.getSnapshot().items
        const ws = items.find(item => item.path === data.context.cwd) ||
          items.find(item => item.path === data.context.root) || activeWorkspace(sessionId)
        if (!ws) throw Object.assign(Error(), {code:'unavailable'})
        const id = data.card.id
        const destination = await ctx.sessions.create({workspaceId:ws.workspaceId})
        if (signal.aborted) return
        ctx.uiWorkspace.openSession(destination)
        open({sessionId:destination, page:'card', id})
      })
    }
    function source(agreementId) {
      return run(async signal => {
        const {sessionId:origin, turn} = await rpc('source', {id:data.card.id, agreementId}, data.context, signal)
        if (signal.aborted || sourceLinkState(origin) !== 'available') return
        close(); ctx.uiWorkspace.openSession(origin)
        if (turn !== undefined) revealTurn(origin, turn, Boolean(agreementId))
      })
    }
    function archive() {
      return run(async signal => {
        await rpc('archive', {id:data.card.id}, data.context, signal)
        if (!signal.aborted) { changed(); await show('list', data.context, signal) }
      })
    }
    function draftView() {
      const check = data.checks.find(entry => entry.seq === checkSeq)
      return h(React.Fragment, null,
        h('p', {className:'bond-handoff-secondary'}, t('handoff.position'), ' · ', positionText(data.position)),
        ...['goal','next','attempts','blocker'].map(key => h('label', {className:'bond-handoff-field', key},
          t('handoff.' + key), h('textarea', {rows:key === 'next' ? 2 : 1, maxLength:2048, value:notes[key],
            'data-handoff-field':key, 'aria-label':t('handoff.' + key), disabled:busy, onChange:e => setNotes({...notes, [key]:e.target.value})}))),
        h('label', {className:'bond-handoff-field'}, t('handoff.command'), h('select', {value:checkSeq ?? '',
          onChange:e => setCheckSeq(e.target.value === '' ? null : Number(e.target.value))},
          h('option', {value:''}, t('handoff.noCommand')), data.checks.map(c => h('option',{key:c.seq,value:c.seq},
            c.command, c.workdir !== '.' && ' · '+c.workdir)))),
        check?.failed && h('span',{className:'bond-handoff-secondary'},t('handoff.toolError')),
        check && h('pre',null,check.result || t('handoff.noOutput')),
        data.agreements.length > 0 && h('div',{className:'bond-handoff-agreements'},h('strong',null,t('handoff.agreements')),
          data.agreements.map(a => h('label',{key:a.id+'@'+a.rev},h('input',{type:'checkbox',
            checked:selected.some(ref => ref.id === a.id && ref.rev === a.rev), onChange:e => setSelected(e.target.checked
              ? [...selected,{id:a.id,rev:a.rev}] : selected.filter(ref => ref.id !== a.id || ref.rev !== a.rev))}),
          ' ',a.text,' · ',t('handoff.receipt',{turn:a.turn,rev:a.rev})))),
        h('div',{className:'bond-handoff-actions'},button('handoff.save',save,{...primary,disabled:disabled||readOnly||!notes.goal.trim()||!notes.next.trim()}),
          button('handoff.choose',() => navigate('list'),{disabled})))
    }
    function cardView() {
      const {card, mismatch, position, agreements} = data
      return h(React.Fragment,null,h('h3',null,card.notes.goal),
        h('p',{className:'bond-handoff-secondary'},t('handoff.position'),' · ',positionText(card.position)),
        h('p',null,h('strong',null,t('handoff.next')),' · ',card.notes.next),
        ...['attempts','blocker'].map(key => card.notes[key] && h('p',{key},h('strong',null,t('handoff.'+key)),' · ',card.notes[key])),
        card.check && h('div',{className:'bond-handoff-field'},h('strong',null,t('handoff.command')),
          h('span',{className:'bond-handoff-secondary'},[card.check.workdir,card.check.failed && t('handoff.toolError')].filter(Boolean).join(' · ')),
          h('pre',null,card.check.command,'\n',card.check.result || t('handoff.noOutput'))),
        agreements.map(a => h('div',{key:a.id},a.text,' ',
          h('button',{type:'button', disabled:disabled || availability !== 'available', onClick:()=>source(a.id)},t('handoff.receipt',{turn:a.turn,rev:a.rev})))),
        card.agreements.length > agreements.length && h('p',{className:'bond-handoff-secondary'},t('handoff.unavailableAgreement')),
        h('div',null,availability === 'available' ? button('handoff.source',()=>source(),{disabled})
          : h('span',null,t(availability === 'archived' ? 'source.conversationArchived' : 'source.conversationUnavailable')),
          card.anchor && h('span',{className:'bond-handoff-secondary'},' · ',t('handoff.turn',{turn:card.anchor.turn}))),
        mismatch && h('p',{className:'bond-handoff-warning',role:'status'},t('handoff.drift',{from:positionText(card.position),to:positionText(position)})),
        h('div',{className:'bond-handoff-actions'},
          card.session !== sessionId ? button(mismatch?'handoff.loadDiff':'handoff.load',resume,{...primary,disabled:disabled||readOnly})
            : button('handoff.new',newChat,{...primary,disabled:disabled||readOnly}),
          button('handoff.copy',copy,{disabled}), button('handoff.archive',archive,{disabled:disabled||readOnly})),
        copied && h('span',{role:'status'},t('handoff.copied')),
        manualCopy && h('label',{className:'bond-handoff-field'},t('handoff.copyManual'),h('textarea',{ref:manual,rows:6,readOnly:true,value:manualCopy})))
    }
    return h('dialog',{ref:dialog,className:'bond-handoff-dialog','aria-label':t('handoff.menu'),
      onCancel:e => {e.preventDefault();close()}},
      h('header',null,h('h2',null,t(visible?.page==='card'?'handoff.saved':visible?.page==='list'?'handoff.choose':'handoff.menu')),
        button('handoff.close',close)),
      h('div',{className:'bond-handoff-body','aria-busy':busy},
        current.error && h('p',{role:'alert'},current.error),
        current.ready && !target?.projectKey && h('p',{role:'status'},t(current.memoryEnabled?'handoff.projectRequired':'error.memory_disabled')),
        visible?.page==='draft' && draftView(), visible?.page==='card' && cardView(),
        visible?.page==='list' && h('div',{className:'bond-handoff-list'},data.cards.length
          ? data.cards.map(card => h('button',{key:card.id,type:'button',disabled,onClick:()=>navigate('card',card.id)},card.goal))
          : h('p',null,t('handoff.empty'))),
        busy && h('p',{role:'status'},t('handoff.loading')),
        error && h('div',{role:'alert'},error,' ',button('reload',()=>run(signal => show(data?.page || request.page,target,signal,data?.card?.id || request.id,Boolean(notes)))))))
  }
  function revealTurn(sessionId, turn, receipt) {
    // Scope to this chat even if the desktop has more than one conversation open.
    function locate() {
      const chat = Array.from(document.querySelectorAll('[data-conversation-session]')).find(el => el.dataset.conversationSession === sessionId)
      const row = chat?.querySelector(receipt ? '[data-project-memory-turn="'+Number(turn)+'"] details.dpm-turn-panel'
        : '[data-chat-turn="'+Number(turn)+'"]')
      if (row && receipt) row.open = true
      if (row) row.scrollIntoView({block:'center'})
      return Boolean(row)
    }
    if (locate()) return
    const observer = new MutationObserver(() => { if (locate()) observer.disconnect() })
    observer.observe(document.body,{childList:true,subtree:true})
    setTimeout(() => observer.disconnect(),1800)
  }
}

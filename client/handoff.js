// Embedded with the host's React instance and translations by build-client.mjs.
export function registerHandoffs(ctx, React, controllerFor, t, uiError, sourceLinkState, subscribeSourceLinks, icon, MemoryBondLogo, ActionDialog, styles) {
  const h = React.createElement
  const {Fragment, useEffect, useRef, useState, useSyncExternalStore} = React
  const word = (key, args) => t('handoff.' + key, args)
  let opened = null
  let version = 0
  const listeners = new Set()
  const unconfirmedInputs = new Map()
  // Keep just the confirmation in tab storage so a reconnect or reload can recover a sent message.
  // The draft text and its revision belong to the live composer.
  function pendingInput(key) {
    if (!unconfirmedInputs.has(key)) {
      try {
        const confirmation = JSON.parse(sessionStorage.getItem(key))
        if (confirmation) unconfirmedInputs.set(key, {confirmation})
      } catch { /* Storage may be unavailable in an embedded client. */ }
    }
    return unconfirmedInputs.get(key)
  }
  function retainInput(key, applied) {
    if (applied) unconfirmedInputs.set(key, applied)
    else unconfirmedInputs.delete(key)
    try {
      if (applied) sessionStorage.setItem(key, JSON.stringify(applied.confirmation))
      else sessionStorage.removeItem(key)
    } catch { /* The current client still has its in-memory copy. */ }
  }
  function subscribe(listener) {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }
  function open(request) {
    opened = request
    for (const notify of listeners) notify()
  }
  function cardsChanged() { version++; open(opened) }
  const close = () => open(null)
  function button(key, onClick, {variant = 'quiet', glyph, className = '', ...props} = {}) {
    return h('button', {type:'button', onClick, className:'bh-btn bh-' + variant + ' ' + className, ...props},
      glyph && icon(glyph, 15), word(key))
  }
  function shortPosition(position) {
    return [position.branch, position.commit?.slice(0, 12)].filter(Boolean).join(' @ ') || word('noCommit')
  }
  ctx.effect(() => {
    const style = document.createElement('style')
    style.textContent = styles
    document.head.appendChild(style)
    return () => style.remove()
  })
  const menuKey = 'dsh-memory-bond.handoff'
  ctx.slots.inject('contextMenu.icon', () => ctx.slots.register({name:'contextMenu.icon', key:menuKey}, () => h(MemoryBondLogo, {size:16})))
  ctx.effect(() => ctx.contextMenus.register({
    id:menuKey, target:'sessionHeader', order:350, observe:() => [ctx.locale, ctx.sessions.list],
    resolve:({sessionId}) => {
      const session = ctx.sessions.list.getSnapshot().byId[sessionId]
      if (!session || session.origin === 'subagent') return []
      return [{id:'handoff', label:word('menu'), icon:{key:menuKey}, run:() => open({sessionId, page:'draft'})}]
    },
  }))
  for (const [name, id, view] of [
    ['conversation.input.dock', 'dsh-memory-bond/handoff-dialog', Surface],
    ['conversation.hero.options', 'dsh-memory-bond/handoff-picker', ResumeHint],
  ]) ctx.slots.inject(name, () => ctx.slots.register({
    name, id, locale:'dsh-memory-bond', inject:sessionId => ({sessionId}),
  }, view))

  function ResumeHint({sessionId}) {
    const change = useSyncExternalStore(subscribe, () => version)
    const controller = controllerFor(sessionId)
    const current = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
    const context = current.ready && current.memoryEnabled && current.context
    const key = context?.projectKey && JSON.stringify([sessionId, context.projectKey, context.cwd])
    const [found, setFound] = useState(null)
    useEffect(() => {
      if (!key) return
      const abort = new AbortController()
      controller.call('handoff-list', {countOnly:true, expectedContext:context}, abort.signal)
        .then(({count}) => { if (!abort.signal.aborted) setFound(count > 0 ? key : null) })
        .catch(() => { if (!abort.signal.aborted) setFound(null) })
      return () => abort.abort()
    }, [key, change])
    return key && found === key && h('button', {type:'button', className:'bond-handoff-resume',
      'data-handoff-resume':true, onClick:() => open({sessionId, page:'list'})}, h(MemoryBondLogo, {size:16}), word('choose'))
  }

  function Surface({sessionId}) {
    const request = useSyncExternalStore(subscribe, () => opened)
    const draftCache = useRef(null)
    return request?.sessionId === sessionId ? h(Dialog, {key:sessionId, request, draftCache}) : null
  }
  function Waiting({message}) {
    return h('div', {className:'bh-generation bh-wait', role:'status'},
      h('span', {className:'bh-wait-logo', 'aria-hidden':true}, h(MemoryBondLogo, {size:32})),
      h('p', null, message))
  }
  function Dialog({request, draftCache}) {
    const el = useRef(null)
    const controller = controllerFor(request.sessionId)
    const current = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
    const context = current.ready && current.memoryEnabled && current.context
    useEffect(() => {
      const node = el.current
      node.showModal()
      return () => node.close()
    }, [])
    return h('dialog', {ref:el, className:'bond-handoff-dialog', 'aria-label':word('menu'),
      onCancel:event => { event.preventDefault(); close() }},
      h('header', {className:'bh-header'},
        h('h2', null, h(MemoryBondLogo, {size:22}), word('menu')),
        h('button', {type:'button', className:'bh-btn bh-close', 'aria-label':word('close'), onClick:close}, icon('close', 18))),
      context?.projectKey ? h(Workspace, {key:JSON.stringify([context.projectKey, context.cwd, context.root, request.page, request.id]),
        context, controller, request, draftCache}) : !current.ready && !current.error ? h(Waiting, {message:word('loading')})
        : h('p', {className:'bh-status', role:'status'}, current.error || (current.memoryEnabled ? word('projectRequired') : t('error.memory_disabled'))))
  }

  function Position({position}) {
    return h('div', {className:'bh-code-position', title:word('position')},
      icon('branch', 13), h('code', null, position.branch || (!position.commit && word('noCommit'))),
      position.commit && h('code', {className:position.branch ? 'bh-sha' : '', title:position.commit}, position.commit.slice(0, 12)))
  }
  function Disclosure({title, hint, glyph, children}) {
    return h('details', {className:'bh-disclosure'},
      h('summary', null, glyph && icon(glyph, 15), title, h('span', {className:'bh-trailing'}, hint,
        h('span', {className:'bh-chevron'}, icon('chevron', 13)))),
      h('div', {className:'bh-disclosure-content'}, children))
  }
  function NoteField({name, label, value, onChange, focus, placeholder = ''}) {
    const id = React.useId()
    const field = useRef(null)
    useEffect(() => { if (focus) field.current?.focus() }, [focus])
    return h('div', null, h('label', {className:'bh-label', htmlFor:id}, label || word(name)),
      h('div', {className:'bh-grow'},
        h('span', {'aria-hidden':true, className:'bh-measure'}, (value || placeholder) + '\u200b'),
        h('textarea', {id, ref:field, value, rows:1, maxLength:2048, placeholder,
          'data-handoff-field':name, onChange:event => onChange(name, event.target.value)})))
  }
  function NotesEditor({notes, generatedGoal, onChange, focus, finish}) {
    const [showBlocker, setShowBlocker] = useState(Boolean(notes.blocker))
    const [focusField, setFocusField] = useState(focus)
    return h('div', {className:'bh-stack'},
      h('div', {className:'bh-titlerow'}, h('span', {className:'bh-kicker'}, word('edit')),
        button('preview', finish, {glyph:'eye'})),
      ...['goal','next',...(showBlocker ? ['blocker'] : [])].map(name => h(NoteField, {key:name, name, value:notes[name], onChange,
        focus:name === focusField, placeholder:name === 'goal' ? generatedGoal : ''})),
      !showBlocker && h('div', {className:'bh-inline-actions'}, button('addBlocker', () => {
        setFocusField('blocker'); setShowBlocker(true)
      }, {variant:'secondary'})))
  }
  function Brief({notes, position, edit}) {
    return h(Fragment, null,
      h('section', null,
        h('div', {className:'bh-titlerow'}, h('span', {className:'bh-kicker'}, word('goal')),
          edit && button('edit', () => edit('goal'), {glyph:'edit'})),
        h('h3', {className:'bh-goal'}, notes.goal),
        h(Position, {position})),
      notes.next && h('section', {className:'bh-next'},
        h('div', {className:'bh-kicker'}, word('next')),
        h('p', {className:'bh-prose'}, notes.next)),
      notes.blocker && h('div', {className:'bh-blocker'}, h('span', {className:'bh-kicker'}, word('blocker')),
        h('p', {className:'bh-prose'}, notes.blocker)))
  }
  const outcomeText = record => word(record.outcome === 'failed' ? 'toolError' : record.outcome)
  function Transcript({record}) {
    return h(Fragment, null, h('pre', null, record.command), h('pre', null, record.result || word('noOutput')))
  }
  function Evidence({records, openSource, extra = false}) {
    if (!records.length) return null
    return h('details', {className:'bh-evidence'},
      h('summary', null, word(extra ? 'additionalCount' : 'evidenceCount', {count:records.length}), icon('chevron', 11)),
      h('ol', {className:'bh-records'}, records.map(record => h('li', {key:record.seq, className:'bh-record'},
        h('div', {className:'bh-record-meta'}, openSource ?
          h('button', {type:'button', className:'bh-turn-link', onClick:() => openSource(record),
            'aria-label':word('sourceTurn', {turn:record.turn})}, word('turn', {turn:record.turn})) : word('turn', {turn:record.turn}),
          ' · ', outcomeText(record), record.workdir !== '.' && ' · ' + record.workdir),
        h(Transcript, {record})))))
  }
  function RecordPicker({progress, checks, selected, toggle, update}) {
    function link(seq, index, include) {
      update(progress.map((row, i) => i !== index ? row : {...row,
        checkSeqs:include ? [...row.checkSeqs, seq] : row.checkSeqs.filter(id => id !== seq)}))
    }
    return h('fieldset', {className:'bh-picker'},
      h('legend', null, word('includedRecords'), ' · ', h('span', {'aria-live':'polite'}, word('selected', {count:selected.length}))),
      checks.map(record => {
        const included = selected.includes(record.seq)
        const owners = progress.filter(row => row.checkSeqs.includes(record.seq))
        return h('div', {key:record.seq, className:'bh-option'},
          h('label', {className:'bh-choice'}, h('input', {type:'checkbox', checked:included,
            'aria-label':word('turn', {turn:record.turn}) + ' · ' + record.command,
            onChange:e => toggle(record.seq, e.target.checked)}),
            h('code', null, record.command)),
          h('details', {className:'bh-attach'},
            h('summary', {title:word('inspectRecord')}, word('turn', {turn:record.turn}), ' · ', outcomeText(record),
              included && !owners.length && ' · ' + word('additional'), icon('chevron', 10)),
            h('div', {className:'bh-record'}, h(Transcript, {record})),
            included && progress.length > 0 && h('fieldset', {className:'bh-associations'},
              h('legend', null, word('linkProgress')),
              progress.map((row, i) => h('label', {className:'bh-choice', key:i},
                h('input', {type:'checkbox', checked:row.checkSeqs.includes(record.seq),
                  onChange:e => link(record.seq, i, e.target.checked)}), row.text || word('progressNumber', {number:i+1}))))))
      }))
  }
  function Progress({progress, checks, selected, editing, toggle, update, remove, openSource}) {
    const [adjusting, setAdjusting] = useState(false), [focus, setFocus] = useState(-1)
    const attached = checks.filter(record => selected.includes(record.seq))
    const extras = attached.filter(record => !progress.some(row => row.checkSeqs.includes(record.seq)))
    return h('section', {className:'bh-progress', 'aria-label':word('progress')},
      h('div', {className:'bh-titlerow'}, h('h3', {className:'bh-kicker'}, word('progress')),
        toggle && checks.length > 0 && button(adjusting ? 'done' : 'adjustRecords', () => setAdjusting(!adjusting),
          {'aria-expanded':adjusting})),
      !progress.length && h('p', {className:'bh-prose bh-progress-empty'}, word('none')),
      adjusting && toggle ? h(RecordPicker, {progress, checks, selected, toggle, update}) :
        h(Fragment, null, progress.map((row, i) => h('div', {key:i, className:'bh-progress-item'},
          editing ? h(Fragment, null, h(NoteField, {name:'progress', label:word('progressNumber', {number:i+1}),
            value:row.text, focus:i===focus, onChange:(_, text) => update(progress.map((p,j) => j===i ? {...p, text} : p))}),
            button('removeProgress', () => { setFocus(-1); remove(i) })) : h('p', {className:'bh-prose'}, row.text),
          h(Evidence, {records:attached.filter(c => row.checkSeqs.includes(c.seq)), openSource}))),
        h(Evidence, {records:extras, openSource, extra:true}),
        editing && h('div', {className:'bh-inline-actions'}, button('addProgress', () => {
          setFocus(progress.length); update([...progress, {text:'', checkSeqs:[]}])
        }, {variant:'secondary', disabled:progress.length >= 12}))))
  }
  function Library({cards, query, setQuery, pick, askDelete, readOnly}) {
    const normalized = query.trim().toLocaleLowerCase()
    const rows = cards.length > 1 && normalized ? cards.filter(c =>
      [c.goal, c.next, c.branch].some(text => text?.toLocaleLowerCase().includes(normalized))) : cards
    const date = new Intl.DateTimeFormat(t('language'), {month:'short', day:'numeric', hour:'2-digit', minute:'2-digit'})
    return h('div', {className:'bh-stack'},
      cards.length > 1 && h('input', {type:'search', className:'bh-search', value:query, placeholder:word('search'),
        'aria-label':word('search'), onChange:event => setQuery(event.target.value)}),
      rows.length ? h('div', {className:'bh-list'}, rows.map(card =>
        h('div', {key:card.id, className:'bh-list-row'},
          h('button', {type:'button', className:'bh-open-card', onClick:() => pick(card.id), 'aria-label':card.goal},
            h('strong', null, card.goal), card.next && h('span', {className:'bh-muted bh-excerpt'}, card.next),
            h('small', {className:'bh-muted'}, [card.branch, date.format(card.saved)].filter(Boolean).join(' · '))),
          h('button', {type:'button', className:'bh-btn bh-quiet bh-trash', disabled:readOnly,
            title:word('delete'), 'aria-label':word('deleteNamed', {goal:card.goal}), onClick:() => askDelete(card)}, icon('trash', 16)))))
        : h('p', {className:'bh-muted'}, word(cards.length ? 'noMatches' : 'empty')))
  }

  function Workspace({context, controller, request, draftCache}) {
    const sessionId = request.sessionId
    const [location, setLocation] = useState(request)
    const [draft, setDraft] = useState(null), [detail, setDetail] = useState(null)
    const [cards, setCards] = useState(null), [query, setQuery] = useState('')
    const [deleteTarget, setDeleteTarget] = useState(null)
    const libraryTab = useRef(null)
    const [editField, setEditField] = useState(null), [generation, setGeneration] = useState(null)
    const [busy, setBusy] = useState(''), [error, setError] = useState(null)
    const [copied, setCopied] = useState(false), [manualCopy, setManualCopy] = useState('')
    const pending = useRef(null), suggestion = useRef(null), manual = useRef(null)
    useEffect(() => {
      if (!draft || (!draft.notes && generation !== 'noTask')) return
      const {id, basis, notes, generatedGoal, checkSeqs, selected} = draft
      draftCache.current = {sessionId, cwd:context.cwd, basis, fields:{id, notes, generatedGoal, checkSeqs, selected}}
    }, [draft, generation, draftCache, sessionId, context.cwd])
    const availability = useSyncExternalStore(subscribeSourceLinks,
      () => detail ? sourceLinkState(detail.card.session) : 'unavailable')
    const {page} = location
    const isDraft = page === 'draft', isCard = page === 'card'
    const readOnly = context.readOnly === true
    const exclusive = busy === 'action'
    function rpc(method, args, signal) {
      return controller.call('handoff-' + method, {...args, language:t('language'), expectedContext:context}, signal)
    }
    function resetFeedback() { setCopied(false); setManualCopy(''); setError(null) }
    async function run(kind, work) {
      if (pending.current?.kind === 'action') return
      pending.current?.abort.abort()
      const abort = new AbortController()
      pending.current = {kind, abort}
      resetFeedback(); setBusy(kind)
      try { await work(abort.signal) }
      catch (err) { if (!abort.signal.aborted) setError(err) }
      finally {
        if (!abort.signal.aborted) { pending.current = null; setBusy('') }
      }
    }
    async function suggest(packet) {
      const abort = new AbortController()
      suggestion.current = abort
      setGeneration('suggesting')
      try {
        const {notes} = await rpc('suggest', {basis:packet.basis}, abort.signal)
        if (abort.signal.aborted) return
        if (notes) setDraft(old => old?.id === packet.id ? {...old, notes, generatedGoal:notes.goal,
          checkSeqs:[...new Set(notes.progress.flatMap(row => row.checkSeqs))]} : old)
        setGeneration(notes ? null : 'noTask')
      } catch (error) {
        if (!abort.signal.aborted) setGeneration({error})
      }
    }
    async function readDraft(signal) {
      suggestion.current?.abort()
      setGeneration(null); setEditField(null); setDraft(null)
      const packet = await rpc('draft', {}, signal)
      if (signal.aborted) return
      // A reviewed card can be reused only while the host still authorizes precisely the same source.
      const cached = draftCache.current
      if (cached?.sessionId === sessionId && cached.cwd === context.cwd && cached.basis === packet.basis) {
        setDraft({...packet, ...cached.fields})
        if (!cached.fields.notes) setGeneration('noTask')
        return
      }
      draftCache.current = null
      setDraft({...packet, notes:null, checkSeqs:[], selected:[]})
      if (packet.hasConversation) void suggest(packet)
      else setGeneration('noConversation')
    }
    async function readCard(id, signal) {
      const value = await rpc('read', {id}, signal)
      if (signal.aborted) return
      setDetail(value)
      return value
    }
    async function fillComposer(value, signal) {
      const binding = ctx.sessions.binding(sessionId)
      if (!binding) throw Object.assign(Error(), {code:'unavailable'})
      const input = ctx.conversation.input
      const state = input.for(binding.ctx).state
      const key = 'dsh-memory-bond:handoff-input:' + JSON.stringify([context.projectKey, sessionId, value.card.id])
      let applied = pendingInput(key)
      const inComposer = applied && (!applied.text || applied.text === value.text) && state.getSnapshot().draft.includes(value.text)
      if (applied && !inComposer) {
        // The user may already have sent the card and started a different draft.
        // Recover the first message before attempting another initialization.
        let recovery
        try { recovery = await rpc('confirm', {...applied.confirmation, submittedOnly:true}, signal) }
        catch (error) {
          if (error.code === 'handoff_changed' && pendingInput(key) === applied) retainInput(key, null)
          throw error
        }
        if (recovery.submitted) {
          if (pendingInput(key) === applied) retainInput(key, null)
          if (!signal.aborted) close()
          return
        }
      }
      if (!inComposer) {
        const selection = {id:value.card.id, position:value.position, acceptDiff:value.mismatch}
        const {text, firstSeq, ticket} = await rpc('input', selection, signal)
        if (signal.aborted) return
        if (input.requestDraftInitialization(binding, {prompt:text, whenDraftExists:'keep'}) !== 'applied')
          throw Object.assign(Error(), {code:'handoff_draft_busy'})
        applied = {text, binding, revision:state.getSnapshot().draftRev, confirmation:{...selection, firstSeq, ticket}}
        retainInput(key, applied)
      }
      applied.confirming = (applied.confirming || 0) + 1
      try {
        await rpc('confirm', applied.confirmation)
      } catch (error) {
        if (applied.confirming === 1 && ctx.sessions.binding(sessionId) === binding && pendingInput(key) === applied) {
          const now = state.getSnapshot()
          // Only retire the exact draft we installed. A changed draft can retry its
          // original acknowledgement without replacing the user's text or attachments.
          const untouched = binding === applied.binding && now.draftRev === applied.revision &&
            now.draft === applied.text && !now.attachmentIds.length
          const retired = untouched && input.requestDraftInitialization(binding, {prompt:'', whenDraftExists:'replace'}) === 'applied'
          if (retired) retainInput(key, null)
          if (!signal.aborted && error.code === 'handoff_changed') await readCard(value.card.id, signal)
          if (!retired && now.draft.includes(applied.text || value.text)) throw Object.assign(Error(), {code:'handoff_draft_unconfirmed'})
        }
        throw error
      } finally { applied.confirming-- }
      if (pendingInput(key) === applied) retainInput(key, null)
      if (!signal.aborted) close()
    }
    function visit(nextPage, id, {autoLoad = false, refresh = false} = {}) {
      return run('read', async signal => {
        setLocation({page:nextPage, id})
        if (nextPage === 'draft') {
          if (!draft || refresh) await readDraft(signal)
        } else if (nextPage === 'list') {
          const result = await rpc('list', {}, signal)
          if (!signal.aborted) setCards(result.cards)
        } else {
          setDetail(null)
          const value = await readCard(id, signal)
          if (autoLoad && value && !value.mismatch && !readOnly) await fillComposer(value, signal)
        }
      })
    }
    useEffect(() => {
      void visit(request.page, request.id, {autoLoad:request.autoLoad})
      return () => { pending.current?.abort.abort(); suggestion.current?.abort() }
    }, [])
    useEffect(() => { if (manualCopy) { manual.current?.focus(); manual.current?.select() } }, [manualCopy])
    function edit(field) { resetFeedback(); setEditField(field) }
    function updateDraft(changes) {
      resetFeedback(); setDraft(old => ({...old, ...changes}))
    }
    const draftNotes = draft?.notes && {...draft.notes, goal:draft.notes.goal.trim() || draft.generatedGoal, next:draft.notes.next.trim(),
      progress:draft.notes.progress.filter(row => row.text.trim()).map(row => ({...row, text:row.text.trim()}))}
    function retainedChecks(progress) {
      return draft.checkSeqs.filter(seq => progress.some(row => row.checkSeqs.includes(seq)) ||
        !draft.notes.progress.some(row => row.checkSeqs.includes(seq)))
    }
    function draftPayload() {
      return {id:draft.id, basis:draft.basis, notes:draftNotes, checkSeqs:retainedChecks(draftNotes.progress), agreements:draft.selected}
    }
    async function newSession(id, signal) {
      const items = ctx.workspaces.list.getSnapshot().items
      const ws = items.find(item => item.path === context.cwd) || items.find(item => item.path === context.root) ||
        items.find(item => item.sessionIds.includes(sessionId))
      if (!ws) throw Object.assign(Error(), {code:'unavailable'})
      const destination = await ctx.sessions.create({workspaceId:ws.workspaceId})
      if (signal.aborted) return
      open({sessionId:destination, page:'card', id, autoLoad:true})
      ctx.uiWorkspace.openSession(destination)
    }
    function save(continueNow) {
      return run('action', async signal => {
        const {id} = await rpc('save', draftPayload(), signal)
        if (signal.aborted) return
        draftCache.current = null
        cardsChanged(); setDraft(null); setEditField(null); setDetail(null); setLocation({page:'card', id, saved:true})
        // The saved card remains usable here if the workspace cannot create a destination.
        const value = await readCard(id, signal)
        if (value && continueNow) await newSession(id, signal)
      })
    }
    function copy() {
      return run('action', async signal => {
        const {text} = isDraft ? await rpc('preview', draftPayload(), signal) : await rpc('read', {id:detail.card.id}, signal)
        if (signal.aborted) return
        try { await navigator.clipboard.writeText(text); if (!signal.aborted) setCopied(true) }
        catch { if (!signal.aborted) setManualCopy(text) }
      })
    }
    function source({agreementId, checkSeq} = {}) {
      return run('action', async signal => {
        const {sessionId:origin, turn} = await rpc('source', {id:detail.card.id, agreementId, checkSeq}, signal)
        if (signal.aborted || sourceLinkState(origin) !== 'available') return
        close(); ctx.uiWorkspace.openSession(origin)
        if (turn !== undefined) revealTurn(origin, turn, Boolean(agreementId))
      })
    }
    function askDelete(card) {
      resetFeedback()
      setDeleteTarget({id:card.id, goal:card.goal})
    }
    function cancelDelete() { setDeleteTarget(null); resetFeedback() }
    function deleteCard() {
      return run('action', async signal => {
        const {cards} = await rpc('delete', {id:deleteTarget.id}, signal)
        if (signal.aborted) return
        cardsChanged(); setDeleteTarget(null); setLocation({page:'list', deleted:true}); setDetail(null)
        setCards(cards)
      })
    }
    const item = isDraft ? (draftNotes && draft) : isCard ? detail?.card : null
    const agreements = isDraft ? draft?.agreements : detail?.agreements
    const unavailable = isCard && detail && detail.card.agreements.length > agreements.length
    const missingNext = isDraft && draftNotes && !draftNotes.next
    const disabled = Boolean(busy || missingNext)
    function selectAgreement(ref, include) {
      const selected = include ? [...draft.selected, {id:ref.id, rev:ref.rev}]
        : draft.selected.filter(a => a.id !== ref.id || a.rev !== ref.rev)
      updateDraft({selected})
    }
    function agreementView() {
      if (!agreements?.length && !unavailable) return null
      return h(Disclosure, {title:word('agreements'), glyph:'file',
        hint:h('span', {className:'bh-muted'}, word('selected', {count:isDraft ? draft.selected.length : agreements.length}))},
        agreements.map(a => {
          const label = word('receipt', {turn:a.turn, rev:a.rev})
          return isDraft ? h('label', {key:a.id, className:'bh-agreement'},
            h('input', {type:'checkbox', checked:draft.selected.some(ref => ref.id === a.id && ref.rev === a.rev),
              onChange:event => selectAgreement(a, event.target.checked)}), h('span', null, a.text, h('small', null, label)))
            : h('div', {key:a.id}, a.text, ' ', h('button', {type:'button', className:'bh-btn bh-link',
              disabled:exclusive || availability !== 'available', onClick:() => source({agreementId:a.id})}, label))
        }),
        unavailable && h('p', {className:'bh-muted'}, word('unavailableAgreement')))
    }
    return h(Fragment, null,
      h('nav', {className:'bh-nav', 'aria-label':word('menu')}, ...[['draft','current'], ['list','library']].map(([view, label]) =>
        h('button', {key:view, type:'button', ref:view === 'list' ? libraryTab : undefined, disabled:exclusive, 'aria-current':(view === 'draft' ? isDraft : !isDraft) ? 'page' : undefined,
          onClick:() => visit(view)}, word(label)))),
      h('div', {className:'bh-body', 'aria-busy':busy === 'read', inert:exclusive || undefined},
        busy === 'read' && !item && (!isDraft || !generation) && (page !== 'list' || !cards) && h(Waiting, {message:word('loading')}),
        isDraft && generation && (generation === 'suggesting' ? h(Waiting, {message:word('suggesting')}) :
          generation.error ? h('div', {className:'bh-generation bh-generation-error'},
            h('div', {role:'alert'}, h('h3', null, word('generationError')), h('p', null, uiError(generation.error))),
            h('div', {className:'bh-inline-actions'}, button('retry', () => visit('draft', null, {refresh:true}), {variant:'secondary', glyph:'refresh'}),
              button('backToChat', close))) : h('div', {className:'bh-generation'}, h('p', {role:'status'}, word(generation)))),
        page === 'list' && location.deleted && h('p', {className:'bh-deleted', role:'status'}, word('deleted')),
        page === 'list' && cards && h(Library, {cards, query, setQuery, pick:id => visit('card', id), askDelete, readOnly}),
        item && h('div', {className:'bh-stack'},
          isCard && detail.mismatch && h('p', {className:'bh-warning', role:'status'},
            word('drift', {from:shortPosition(item.position), to:shortPosition(detail.position)})),
          location.saved && h('span', {className:'bh-muted bh-row', role:'status'}, icon('check', 14), word('saved')),
          isDraft && editField ? h(NotesEditor, {notes:item.notes, generatedGoal:draft.generatedGoal, focus:editField,
            finish:() => { updateDraft({notes:draftNotes, checkSeqs:retainedChecks(draftNotes.progress)}); setEditField(null) },
            onChange:(name, value) => updateDraft({notes:{...draft.notes, [name]:value}})}) :
            h(Brief, {notes:isDraft ? draftNotes : item.notes, position:item.position, edit:isDraft && edit}),
          h(Progress, {key:isDraft ? 'draft' : item.id, progress:item.notes.progress, checks:item.checks,
            selected:isDraft ? draft.checkSeqs : item.checks.map(record => record.seq), editing:isDraft && Boolean(editField),
            toggle:isDraft && ((seq, include) => updateDraft({checkSeqs:include ? [...draft.checkSeqs, seq] : draft.checkSeqs.filter(id => id!==seq)})),
            update:progress => updateDraft({notes:{...draft.notes, progress}}),
            remove:index => {
              const progress = draft.notes.progress.filter((_, i) => i !== index)
              updateDraft({notes:{...draft.notes, progress}, checkSeqs:retainedChecks(progress)})
            },
            openSource:isDraft ? record => { close(); revealTurn(sessionId, record.turn, false) }
              : availability === 'available' && (record => source({checkSeq:record.seq}))}),
          agreementView(),
          isCard && h('div', {className:'bh-titlerow'},
            h('div', {className:'bh-selection'}, availability === 'available' ? button('source', () => source(), {glyph:'history', disabled:exclusive})
              : h('span', {className:'bh-muted'}, t(availability === 'archived' ? 'source.conversationArchived' : 'source.conversationUnavailable')),
              item.anchor && h('span', {className:'bh-muted'}, word('turn', {turn:item.anchor.turn}))),
            button('delete', () => askDelete({id:item.id, goal:item.notes.goal}), {glyph:'trash', disabled:exclusive || readOnly}))),
        manualCopy && h('label', {className:'bh-label'}, word('copyManual'),
          h('textarea', {className:'bh-manual-copy', ref:manual, rows:5, readOnly:true, value:manualCopy}))),
      deleteTarget && h(ActionDialog, {className:'bond-handoff-dialog bh-delete-dialog', title:word('deleteTitle'), busy:exclusive, returnFocus:libraryTab,
        onCancel:cancelDelete},
        h('p', {className:'bh-delete-goal'}, deleteTarget.goal), h('p', {className:'bh-delete-help'}, word('deleteHelp')),
        error && h('p', {role:'alert'}, uiError(error)),
        h('div', {className:'bh-inline-actions'},
          h('button', {type:'button', className:'bh-btn bh-secondary', 'data-autofocus':true, disabled:exclusive,
            onClick:cancelDelete}, t('cancel')),
          button('delete', deleteCard, {variant:'primary', disabled:exclusive || readOnly}))),
      error && !deleteTarget && h('div', {className:'bh-error', role:'alert'}, uiError(error),
        error.code !== 'handoff_draft_busy' && h('button', {type:'button', className:'bh-btn bh-link',
          onClick:() => visit(page, location.id, {refresh:true})}, t('reload'))),
      missingNext && h('p', {className:'bh-status', role:'status'}, t('error.handoff_notes_required')),
      readOnly && item && h('p', {className:'bh-status'}, t('error.read_only')),
      item && h('footer', {className:'bh-footer'},
        button(copied ? 'copied' : 'copy', copy, {className:'bh-copy', glyph:copied ? 'check' : 'copy', disabled, 'aria-live':'polite'}),
        isDraft && button('save', () => save(false), {variant:'secondary', disabled:disabled || readOnly}),
        isDraft ? button('continue', () => save(true), {variant:'primary', disabled:disabled || readOnly}) :
          button(item.session === sessionId ? 'new' : detail.mismatch ? 'loadDiff' : 'load', () => run('action',
            signal => item.session === sessionId ? newSession(item.id, signal) : fillComposer(detail, signal)),
          {variant:'primary', disabled:disabled || readOnly})))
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

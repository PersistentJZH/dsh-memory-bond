// Embedded with the host's React instance and translations by build-client.mjs.
export function registerHandoffs(ctx, React, controllerFor, t, uiError, sourceLinkState, subscribeSourceLinks, icon, styles) {
  const h = React.createElement
  const {Fragment, useEffect, useRef, useState, useSyncExternalStore} = React
  const word = (key, args) => t('handoff.' + key, args)
  let opened = null
  let version = 0
  const listeners = new Set()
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
  function button(key, onClick, {variant = 'quiet', glyph, after, className = '', ...props} = {}) {
    return h('button', {type:'button', onClick, className:'bh-btn bh-' + variant + ' ' + className, ...props},
      glyph && icon(glyph, 15), word(key), after && icon(after, 15))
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
  ctx.effect(() => ctx.contextMenus.register({
    id:'dsh-memory-bond.handoff', target:'sessionHeader', order:350, observe:() => [ctx.locale, ctx.sessions.list],
    resolve:({sessionId}) => {
      const session = ctx.sessions.list.getSnapshot().byId[sessionId]
      if (!session || session.origin === 'subagent') return []
      return [{id:'handoff', label:word('menu'), run:() => open({sessionId, page:'draft'})}]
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
      'data-handoff-resume':true, onClick:() => open({sessionId, page:'list'})}, icon('handoff', 15), word('choose'))
  }

  function Surface({sessionId}) {
    const request = useSyncExternalStore(subscribe, () => opened)
    const draftCache = useRef(null)
    return request?.sessionId === sessionId ? h(Dialog, {key:sessionId, request, draftCache}) : null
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
        h('span', {className:'bh-symbol'}, icon('handoff', 20)), h('h2', null, word('menu')),
        h('button', {type:'button', className:'bh-btn bh-close', 'aria-label':word('close'), onClick:close}, icon('close', 18))),
      context?.projectKey ? h(Workspace, {key:JSON.stringify([context.projectKey, context.cwd, context.root, request.page, request.id]),
        context, controller, request, draftCache}) : h('p', {className:'bh-status', role:'status'}, current.error ||
          (!current.ready ? word('loading') : current.memoryEnabled ? word('projectRequired') : t('error.memory_disabled'))))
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
  function NoteField({name, value, onChange, focus, invalid}) {
    const id = React.useId()
    const field = useRef(null)
    useEffect(() => { if (focus) field.current?.focus() }, [focus])
    const placeholder = name === 'goal' || name === 'next' ? word(name + 'Placeholder') : ''
    return h('div', null, h('label', {className:'bh-label', htmlFor:id}, word(name)),
      h('div', {className:'bh-grow'},
        h('span', {'aria-hidden':true, className:'bh-measure'}, (value || placeholder) + '\u200b'),
        h('textarea', {id, ref:field, value, rows:1, maxLength:2048, placeholder,
          required:name === 'goal' || name === 'next', 'aria-invalid':invalid || undefined,
          'data-handoff-field':name, onChange:event => onChange(name, event.target.value)})))
  }
  function NotesEditor({notes, onChange, focus, missing, finish}) {
    const [optional, setOptional] = useState(() => ['attempts','blocker'].filter(name => notes[name]))
    const [focusField, setFocusField] = useState(focus)
    useEffect(() => { setFocusField(focus) }, [focus, missing])
    const hidden = ['attempts','blocker'].filter(name => !optional.includes(name))
    return h('div', {className:'bh-stack'},
      h('div', {className:'bh-titlerow'}, h('span', {className:'bh-kicker'}, word('edit')),
        button('preview', finish, {glyph:'eye'})),
      ...['goal','next',...optional].map(name => h(NoteField, {key:name, name, value:notes[name], onChange,
        focus:name === focusField, invalid:missing === name})),
      missing && h('p', {className:'bh-muted', role:'alert'}, t('error.handoff_notes_required')),
      hidden.length > 0 && h('div', {className:'bh-inline-actions'}, hidden.map(name =>
        button(name === 'attempts' ? 'addAttempts' : 'addBlocker', () => {
          setFocusField(name); setOptional([...optional, name])
        }, {key:name, variant:'secondary'}))))
  }
  function Brief({notes, position, edit, suggesting}) {
    return h(Fragment, null,
      h('section', null,
        h('div', {className:'bh-titlerow'}, h('span', {className:'bh-kicker'}, word('goal')),
          h('div', {className:'bh-row'},
            suggesting && h('span', {className:'bh-muted', role:'status'}, word('suggesting')),
            edit && button('edit', () => edit('goal'), {glyph:'edit'}))),
        notes.goal ? h('h3', {className:'bh-goal'}, notes.goal) : button('addGoal', () => edit('goal'), {variant:'link'}),
        h(Position, {position})),
      h('section', {className:'bh-next'},
        h('div', {className:'bh-kicker'}, icon('forward', 14), word('next')),
        notes.next ? h('p', {className:'bh-prose'}, notes.next) : button('addNext', () => edit('next'), {variant:'link'})),
      notes.blocker && h('div', {className:'bh-blocker'}, h('span', {className:'bh-kicker'}, word('blocker')),
        h('p', {className:'bh-prose'}, notes.blocker)))
  }
  function CommandRecord({check, checks, select}) {
    if (!check && !checks?.length) return null
    const outcome = check?.outcome
    return h(Disclosure, {title:word('command'), glyph:'terminal',
      hint:check ? h('span', {className:'bh-outcome', 'data-outcome':outcome},
        word(outcome === 'failed' ? 'toolError' : outcome), ' · ', word('turn', {turn:check.turn})) :
        h('span', {className:'bh-muted'}, word('noCommand'))},
      checks && h('label', null, h('span', {className:'bh-label'}, word('selectCommand')),
        h('select', {className:'bh-select', 'aria-label':word('selectCommand'), value:check?.seq ?? '',
          onChange:event => select(event.target.value === '' ? null : Number(event.target.value))},
          h('option', {value:''}, word('noCommand')), checks.map(item => h('option', {key:item.seq, value:item.seq},
            word('turn', {turn:item.turn}), ' · ', item.command)))),
      check && h('div', {className:'bh-record'},
        check.workdir !== '.' && h('div', {className:'bh-muted'}, check.workdir),
        h('pre', null, check.command), h('pre', null, check.result || word('noOutput'))))
  }
  function Library({cards, query, setQuery, pick}) {
    const normalized = query.trim().toLocaleLowerCase()
    const rows = cards.length > 1 && normalized ? cards.filter(c =>
      [c.goal, c.next, c.branch].some(text => text?.toLocaleLowerCase().includes(normalized))) : cards
    const date = new Intl.DateTimeFormat(t('language'), {month:'short', day:'numeric', hour:'2-digit', minute:'2-digit'})
    return h('div', {className:'bh-stack'},
      cards.length > 1 && h('input', {type:'search', className:'bh-search', value:query, placeholder:word('search'),
        'aria-label':word('search'), onChange:event => setQuery(event.target.value)}),
      rows.length ? h('div', {className:'bh-list'}, rows.map(card =>
        h('button', {key:card.id, type:'button', onClick:() => pick(card.id), 'aria-label':card.goal},
          h('strong', null, card.goal), h('span', {className:'bh-muted bh-excerpt'}, card.next),
          h('small', {className:'bh-muted'}, [card.branch, date.format(card.saved)].filter(Boolean).join(' · ')),
          icon('chevron', 15)))) : h('p', {className:'bh-muted'}, word(cards.length ? 'noMatches' : 'empty')))
  }

  function Workspace({context, controller, request, draftCache}) {
    const sessionId = request.sessionId
    const [location, setLocation] = useState(request)
    const [draft, setDraft] = useState(null), [detail, setDetail] = useState(null)
    const [cards, setCards] = useState(null), [query, setQuery] = useState('')
    const [editField, setEditField] = useState(null), [suggesting, setSuggesting] = useState(false)
    const [missing, setMissing] = useState(null)
    const [busy, setBusy] = useState(''), [error, setError] = useState(null)
    const [copied, setCopied] = useState(false), [manualCopy, setManualCopy] = useState('')
    const pending = useRef(null), suggestion = useRef(null), manual = useRef(null)
    const edited = useRef(false)
    useEffect(() => {
      if (!draft || !edited.current) return
      const {id, basis, notes, checkSeq, selected} = draft
      draftCache.current = {sessionId, cwd:context.cwd, basis, fields:{id, notes, checkSeq, selected}}
    }, [draft, draftCache, sessionId, context.cwd])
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
    function stopSuggestion() { suggestion.current?.abort(); setSuggesting(false) }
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
      setSuggesting(true)
      try {
        const {notes} = await rpc('suggest', {basis:packet.basis}, abort.signal)
        if (notes && !abort.signal.aborted) setDraft(old => old?.id === packet.id ? {...old, notes} : old)
      } catch { /* The local draft stays editable without the model. */ }
      finally { if (!abort.signal.aborted) setSuggesting(false) }
    }
    async function readDraft(signal, previous) {
      stopSuggestion()
      const packet = await rpc('draft', {}, signal)
      if (signal.aborted) return
      if (!previous) {
        // Reopening the dialog reauthorizes the evidence before recovering edits held in this chat.
        const cached = draftCache.current
        if (cached?.sessionId === sessionId && cached.cwd === context.cwd && cached.basis === packet.basis) {
          edited.current = true
          setDraft({...packet, ...cached.fields})
          return
        }
        edited.current = false
        draftCache.current = null
      }
      const oldCheck = previous?.checks.find(item => item.seq === previous.checkSeq)
      // Refresh keeps the owner's text and only carries selections that still match the new evidence.
      const checkSeq = previous ? packet.checks.find(item => item.seq === oldCheck?.seq &&
        item.command === oldCheck.command && item.result === oldCheck.result)?.seq ?? null : packet.checkSeq
      const selected = previous?.selected.filter(ref => packet.agreements.some(a => a.id === ref.id && a.rev === ref.rev)) ?? []
      setDraft({...packet, checkSeq, selected, notes:previous?.notes ?? packet.notes})
      if (!previous && packet.canSuggest) void suggest(packet)
    }
    async function readCard(id, signal) {
      const value = await rpc('read', {id}, signal)
      if (signal.aborted) return
      setDetail(value)
      return value
    }
    async function fillComposer(value, signal) {
      const {text} = await rpc('input', {id:value.card.id, position:value.position, acceptDiff:value.mismatch}, signal)
      if (signal.aborted) return
      const binding = ctx.sessions.binding(sessionId)
      const outcome = binding && ctx.conversation.input.requestDraftInitialization(binding, {prompt:text, whenDraftExists:'keep'})
      if (outcome !== 'applied') throw Object.assign(Error(), {code:'handoff_draft_busy'})
      close()
    }
    function visit(nextPage, id, {autoLoad = false, refresh = false} = {}) {
      return run('read', async signal => {
        setLocation({page:nextPage, id})
        if (nextPage === 'draft') {
          if (!draft || refresh) await readDraft(signal, draft)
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
    function edit(field) { stopSuggestion(); resetFeedback(); setEditField(field) }
    function updateDraft(changes) {
      edited.current = true
      resetFeedback(); setMissing(null); setDraft(old => ({...old, ...changes}))
    }
    function needsInput() {
      const field = ['goal','next'].find(key => !draft.notes[key].trim())
      if (field) { edit(field); setMissing(field) }
      return Boolean(field)
    }
    function draftPayload() {
      return {id:draft.id, basis:draft.basis, notes:draft.notes, checkSeq:draft.checkSeq, agreements:draft.selected}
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
      if (needsInput()) return
      return run('action', async signal => {
        stopSuggestion()
        const {id} = await rpc('save', draftPayload(), signal)
        if (signal.aborted) return
        edited.current = false
        draftCache.current = null
        cardsChanged(); setDraft(null); setEditField(null); setMissing(null); setDetail(null); setLocation({page:'card', id, saved:true})
        // The saved card remains usable here if the workspace cannot create a destination.
        const value = await readCard(id, signal)
        if (value && continueNow) await newSession(id, signal)
      })
    }
    function copy() {
      if (isDraft && needsInput()) return
      return run('action', async signal => {
        if (isDraft) stopSuggestion()
        const {text} = isDraft ? await rpc('preview', draftPayload(), signal) : await rpc('read', {id:detail.card.id}, signal)
        if (signal.aborted) return
        try { await navigator.clipboard.writeText(text); if (!signal.aborted) setCopied(true) }
        catch { if (!signal.aborted) setManualCopy(text) }
      })
    }
    function source(agreementId) {
      return run('action', async signal => {
        const {sessionId:origin, turn} = await rpc('source', {id:detail.card.id, agreementId}, signal)
        if (signal.aborted || sourceLinkState(origin) !== 'available') return
        close(); ctx.uiWorkspace.openSession(origin)
        if (turn !== undefined) revealTurn(origin, turn, Boolean(agreementId))
      })
    }
    function archive() {
      return run('action', async signal => {
        await rpc('archive', {id:detail.card.id}, signal)
        if (signal.aborted) return
        cardsChanged(); setLocation({page:'list'}); setDetail(null); setCards(null)
        const result = await rpc('list', {}, signal)
        if (!signal.aborted) setCards(result.cards)
      })
    }
    const item = isDraft ? draft : isCard ? detail?.card : null
    const check = isDraft ? draft?.checks.find(c => c.seq === draft.checkSeq) : detail?.card.check
    const agreements = isDraft ? draft?.agreements : detail?.agreements
    const unavailable = isCard && detail && detail.card.agreements.length > agreements.length
    const disabled = Boolean(busy)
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
              disabled:exclusive || availability !== 'available', onClick:() => source(a.id)}, label))
        }),
        unavailable && h('p', {className:'bh-muted'}, word('unavailableAgreement')))
    }
    return h(Fragment, null,
      h('nav', {className:'bh-nav', 'aria-label':word('menu')}, ...[['draft','current'], ['list','library']].map(([view, label]) =>
        h('button', {key:view, type:'button', disabled:exclusive, 'aria-current':(view === 'draft' ? isDraft : !isDraft) ? 'page' : undefined,
          onClick:() => visit(view)}, word(label)))),
      h('div', {className:'bh-body', 'aria-busy':busy === 'read', inert:exclusive || undefined},
        busy === 'read' && !item && (page !== 'list' || !cards) && h('p', {className:'bh-muted', role:'status'}, word('loading')),
        page === 'list' && cards && h(Library, {cards, query, setQuery, pick:id => visit('card', id)}),
        item && h('div', {className:'bh-stack'},
          isCard && detail.mismatch && h('p', {className:'bh-warning', role:'status'},
            word('drift', {from:shortPosition(item.position), to:shortPosition(detail.position)})),
          location.saved && h('span', {className:'bh-muted bh-row', role:'status'}, icon('check', 14), word('saved')),
          isDraft && editField ? h(NotesEditor, {notes:item.notes, focus:editField, missing, finish:() => setEditField(null),
            onChange:(name, value) => updateDraft({notes:{...draft.notes, [name]:value}})}) :
            h(Brief, {notes:item.notes, position:item.position, edit:isDraft && edit, suggesting:isDraft && suggesting}),
          h('div', null,
            !(isDraft && editField) && item.notes.attempts && h(Disclosure, {title:word('attempts'), glyph:'history'},
              h('p', {className:'bh-prose'}, item.notes.attempts)),
            h(CommandRecord, {check, checks:isDraft ? draft.checks : null, select:seq => updateDraft({checkSeq:seq})}),
            agreementView()),
          isCard && h('div', {className:'bh-titlerow'},
            h('div', {className:'bh-selection'}, availability === 'available' ? button('source', () => source(), {glyph:'history', disabled:exclusive})
              : h('span', {className:'bh-muted'}, t(availability === 'archived' ? 'source.conversationArchived' : 'source.conversationUnavailable')),
              item.anchor && h('span', {className:'bh-muted'}, word('turn', {turn:item.anchor.turn}))),
            button('archive', archive, {disabled:exclusive || readOnly}))),
        manualCopy && h('label', {className:'bh-label'}, word('copyManual'),
          h('textarea', {className:'bh-manual-copy', ref:manual, rows:5, readOnly:true, value:manualCopy}))),
      error && h('div', {className:'bh-error', role:'alert'}, uiError(error),
        error.code !== 'handoff_draft_busy' && h('button', {type:'button', className:'bh-btn bh-link',
          onClick:() => visit(page, location.id, {refresh:true})}, t('reload'))),
      readOnly && item && h('p', {className:'bh-status'}, t('error.read_only')),
      item && h('footer', {className:'bh-footer'},
        button(copied ? 'copied' : 'copy', copy, {className:'bh-copy', glyph:copied ? 'check' : 'copy', disabled, 'aria-live':'polite'}),
        isDraft && button('save', () => save(false), {variant:'secondary', disabled:disabled || readOnly}),
        isDraft ? button('continue', () => save(true), {variant:'primary', after:'forward', disabled:disabled || readOnly}) :
          button(item.session === sessionId ? 'new' : detail.mismatch ? 'loadDiff' : 'load', () => run('action',
            signal => item.session === sessionId ? newSession(item.id, signal) : fillComposer(detail, signal)),
          {variant:'primary', after:'forward', disabled:disabled || readOnly})))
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

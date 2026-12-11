// The host loads a single browser script. The build supplies both locale dictionaries.
export function loadMemoryClient(dictionaries, registerHandoffs, handoffStyles, createSourceNavigation, registerAnswerCitations, memoryStatement) {
  window.__ModuleLoader__.load({
    id: 'dsh-memory-bond',
    factory(require) {
      const React = require('react')
      return { inject: ['connection', 'slots', 'locale', 'sessions', 'workspaces', 'uiWorkspace', 'uiConversation'], apply: ctx => apply(ctx, React) }
    },
  })

  function apply(ctx, React) {
    const section = 'dsh-memory-bond'
    ctx.effect(() => ctx.locale.register(section, dictionaries))
    const t = ctx.locale.bind(section)
    const openSource = createSourceNavigation(ctx, t)
    const h = React.createElement
    const { useEffect, useState, useSyncExternalStore } = React
    const CloseSettings = React.createContext(null)
    const channel = '/api'
    const empty = Object.freeze({ proposals: [], rules: [], saved: [], ready: false })
    const guidanceLabels = {
      mandatory: 'guidance.mandatory', duplicate: 'guidance.duplicate', unavailable: 'guidance.unavailable',
      review_required: 'guidance.review_required', ambiguous: 'guidance.ambiguous', permitted: 'guidance.permitted',
    }
    const fieldStyle = { display: 'grid', gap: '.15rem', marginBlock: '.35rem' }
    const actionStyle = { display: 'flex', gap: '.75rem', marginBlockStart: '.5rem', flexWrap: 'wrap' }

    function controller(connection, sessionId) {
      const viewMethod = sessionId === undefined ? 'get-settings' : 'view'
      let snapshot = empty
      let active
      let detach
      const listeners = new Set()
      const publish = value => {
        snapshot = value
        for (const listener of listeners) listener()
      }
      async function call(method, payload = {}, signal) {
        const args = sessionId === undefined ? payload : { ...payload, sessionId }
        const response = await connection.rpc.call(channel, 'project-memory-ui/' + method, args, signal)
        if (!response.ok) throw Object.assign(Error(response.error.message), { code: response.error.code })
        return response.value
      }
      function refresh(current) {
        active?.abort()
        const run = new AbortController()
        active = run
        if (current) publish({ ...current, ready: true })
        const observe = async () => {
          let version = current?.version
          let lease = current?.lease
          while (!run.signal.aborted) {
            try {
              const result = await call(viewMethod, { version, lease }, run.signal)
              if (run.signal.aborted) return
              version = result.version
              lease = result.lease
              // Open receipt/source details still reauthorize on renewal. Reuse already
              // received collections when the server certifies the session projection.
              publish(result.unchanged ? { ...snapshot, version, lease } : { ...result, ready: true })
            } catch (e) {
              if (run.signal.aborted) return
              // Reconnect/query failures close this view until the host reauthorizes it.
              publish({ ...empty, error: uiError(e) })
              version = undefined
              lease = undefined
              await new Promise(resolve => setTimeout(resolve, 1500))
            }
          }
        }
        void observe()
      }
      function generationChanged() {
        active?.abort()
        publish(empty)
        if (connection.generation?.getSnapshot()) refresh()
      }
      async function refreshOnce() {
        if (sessionId !== undefined) return
        const before = snapshot
        const result = await call('get-settings', {})
        // A save, reconnect or newer observation may have replaced the snapshot while this
        // request was in flight. Never roll that newer state back with an older poll.
        if (snapshot !== before) return
        publish({ ...result, ready: true })
      }
      return {
        call, refresh, refreshOnce, refreshIfObserved: current => { if (listeners.size) refresh(current) },
        getSnapshot: () => snapshot,
        subscribe: listener => {
          listeners.add(listener)
          if (listeners.size === 1) {
            detach = connection.generation?.subscribe(generationChanged)
            if (!connection.generation || connection.generation.getSnapshot()) refresh()
          }
          return () => {
            listeners.delete(listener)
            if (listeners.size) return
            detach?.()
            active?.abort()
            snapshot = empty
          }
        },
      }
    }
    function label(text, control) { return h('label', { style: fieldStyle }, text, control) }
    function field(name, value, text, options = {}) {
      return label(text, h('input', { name, defaultValue: value || '', maxLength: 4096, ...options }))
    }
    function pathsFrom(text) {
      return String(text).split('\n').map(p => p.trim()).filter(Boolean)
    }
    // A review answers with a receipt: its state is confirmed or rejected.
    function assertAccepted(result) {
      const outcome = result?.state ?? result?.status
      if (outcome && !['pending', 'confirmed', 'rejected', 'duplicate'].includes(outcome))
        throw Object.assign(Error(result.message || result.reason || outcome), { code: result.reason || outcome })
      return result
    }
    function reviewBlocked(item) {
      return ['mandatory', 'duplicate', 'unavailable'].includes(item.guidance?.status)
    }
    function ReviewRelationships({ index, item, related, projectRules }) {
      const [search, setSearch] = useState('')
      const ids = new Set(related.map(r => r.id))
      const other = projectRules.filter(r => !ids.has(r.id))
      const choices = other.filter(r => [r.id, r.topic, r.when, r.action, ...(r.paths || [])]
        .join(' ').toLowerCase().includes(search.toLowerCase()))
      const description = rule => rule.usage === 'on_demand' && rule.topic
        ? t('rule.onDemand', { topic: rule.topic }) : [rule.when, rule.action].filter(Boolean).join(' → ')
      const option = rule => h('option', { key: rule.id, value: rule.id + '@' + rule.rev },
        t('rule.replace', { ref: rule.id + '@' + rule.rev, description: description(rule) }))
      return h(React.Fragment, null,
        related.length > 0 && h('ul', { 'aria-label': t('review.related') }, related.map(r =>
          h('li', { key: r.id }, description(r)))),
        other.length > 0 && label(t('review.findOthers'), h('input', { type: 'search', value: search,
          onChange: e => setSearch(e.target.value) })),
        label(t('review.relationship'), h('select', { name: index + '-relationship',
          defaultValue: item.replace ? item.replace.id + '@' + item.replace.rev : '' },
          h('option', { value: '' }, t('review.choose')), h('option', { value: 'coexist' }, t('review.coexist')),
          related.length > 0 && h('optgroup', { label: t('review.related') }, related.map(option)),
          choices.length > 0 && h('optgroup', { label: t('review.others') }, choices.map(option)))))
    }
    // Imported Markdown stays literal in the editor and receipt. Render common inline
    // formatting as text and React elements; link destinations remain inspectable.
    function importPreview(text, query) {
      const tokens = /(`+)([^\n]+?)\1|\*\*([^*\n]+)\*\*|\[([^\]\n]+)\]\(([^()\s]+)\)/gu
      const parts = []
      let end = 0
      for (const match of text.matchAll(tokens)) {
        parts.push(highlight(text.slice(end, match.index), query))
        const [, ticks, code, bold, label, destination] = match
        parts.push(ticks ? h('code', { key: match.index }, highlight(code, query)) :
          bold ? h('strong', { key: match.index }, highlight(bold, query)) :
          h(React.Fragment, { key: match.index }, highlight(label, query), ' (',
            h('code', null, highlight(destination, query)), ')'))
        end = match.index + match[0].length
      }
      parts.push(highlight(text.slice(end), query))
      return parts
    }
    function Row({ item, index, rules, source, batch, scope, projectName, query, readOnly, error }) {
      const manual = source?.origin === 'manual'
      const file = source?.fileImport
      const key = name => index + '-' + name
      const id = React.useId()
      const { guidance } = item
      const blocked = reviewBlocked(item)
      const local = guidance?.status === 'permitted'
      const checkGuidance = ['review_required', 'ambiguous'].includes(guidance?.status)
      const [selected, setSelected] = useState(!blocked)
      // Mount the optional fields on first edit and keep the draft if the editor closes.
      const [panel, setPanel] = useState(null)
      const editing = panel === 'edit'
      const [preview, setPreview] = useState(item)
      const related = file ? [] : (item.related ?? []).filter(r => r.scope !== 'profile')
      const hasRelation = related.length > 0 || Boolean(item.replace)
      const relationships = () => h(ReviewRelationships, { index, item, related, projectRules: rules })
      useEffect(() => {
        if (selected && !blocked && ['needs_clarification', 'needs_resolution', 'repo_guidance_review_required'].includes(error?.code))
          setPanel('edit')
      }, [error])
      const exceptionFields = () => h(React.Fragment, null,
        field(key('environment'), '', t('review.environment'), { required: local }),
        field(key('scope'), '', t('review.exceptionScope'), { required: local }),
        field(key('present'), '', t('review.presentCommands')),
        field(key('absent'), '', t('review.absentCommands')))
      const guidanceCheck = () => h('label', { className: 'dpm-review-check' },
        h('input', { name: key('guidanceReviewed'), type: 'checkbox', required: checkGuidance }), t('review.guidanceReviewed'))
      function toggleEdit(event) {
        if (!editing) { setPanel('edit'); return }
        const form = event.currentTarget.form
        const action = form.elements.namedItem(key('action'))
        if (!action.reportValidity()) return
        const fields = new FormData(form)
        setPreview({ action: action.value, when: fields.get(key('when')), exceptions: fields.get(key('exceptions')),
          paths: pathsFrom(fields.get(key('paths'))), hard: { branch: fields.get(key('branch')) } })
        setPanel('preview')
      }
      const title = h('span', { className: 'dpm-review-title' }, file ? importPreview(preview.action, query) : highlight(preview.action, query))
      const constraints = [
        preview.when && [t('detail.when'), preview.when],
        preview.exceptions && [t('review.exceptions'), preview.exceptions],
        preview.paths?.length > 0 && [t('detail.paths'), preview.paths.join(t('listSeparator'))],
        preview.hard?.branch && [t('review.branch'), preview.hard.branch],
      ].filter(Boolean)
      return h('div', { className: 'dpm-review-item' },
        batch ? h('label', { className: 'dpm-review-check' },
          h('input', { type: 'checkbox', name: 'selected', value: String(index), checked: selected, disabled: blocked || readOnly,
            onChange: event => setSelected(event.target.checked) }), title)
          : h(React.Fragment, null, h('input', { type: 'hidden', name: 'selected', value: String(index), disabled: blocked }), title),
        !batch && h('p', { className: 'dpm-meta' }, h(ScopeLabel, { scope, projectName })),
        constraints.length > 0 && !editing && h('dl', { className: 'dpm-review-conditions' }, constraints.map(([name, text]) =>
          h(React.Fragment, { key: name }, h('dt', null, name), h('dd', null, highlight(text, query))))),
        guidanceLabels[guidance?.status] && h('p', { className: 'dpm-review-note', role: 'note' }, t(guidanceLabels[guidance.status]),
          guidance.path ? ' · ' + guidance.path : '', guidance.excerpt ? ' · ' + guidance.excerpt : ''),
        h('fieldset', { className: 'dpm-review-fields', disabled: !selected || blocked || readOnly, 'aria-label': t('review.title') },
          checkGuidance && guidanceCheck(),
          local && exceptionFields(),
          hasRelation && relationships(),
          h('div', { className: 'dpm-review-tools' },
            !blocked && h('button', { type: 'button', className: 'dpm-tool', 'aria-expanded': editing,
              'aria-controls': id, onClick: toggleEdit }, t(editing ? 'review.done' : 'edit')),
            h('details', { className: 'dpm-review-source', 'data-review-source': true },
              h('summary', null, t('review.source')),
              h('div', { className: 'dpm-review-evidence' },
                file ? h('p', null, t('source.fileImport', file)) :
                  h(React.Fragment, null,
                    h('p', null, source?.toolResult ? t('source.toolResult', source.toolResult) :
                      manual ? t('source.manual') : t('source.excerpt')),
                    source?.turnId != null && h('p', { className: 'dpm-meta' }, t('turn', { number: source.turnId }),
                      source.sessionId && ' · ' + t('session', { id: source.sessionId }))),
                !source?.toolResult && item.user_quote && h('blockquote', null, item.user_quote),
                item.actionInferred && !file && !manual && !source?.toolResult && item.action !== item.user_quote &&
                  h('p', null, t('review.verifyAction')),
                guidance?.files?.filter(f => f.path !== file?.path || f.hash !== file?.sha256)
                  .map(f => h('p', { key: f.path, className: 'dpm-meta' }, f.path, ' · ', f.hash))))),
          h('div', { className: 'dpm-review-editor', id, hidden: !editing },
            panel && h(React.Fragment, null,
              label(t('content'), h('textarea', { name: key('action'), required: true, defaultValue: item.action, maxLength: 4096, rows: 2 })),
              field(key('when'), item.when, t('review.when')),
              h('details', null, h('summary', null, t('review.moreConditions')),
                field(key('exceptions'), item.exceptions, t('review.exceptions')),
                label(t('review.paths'), h('textarea', { name: key('paths'), rows: 2, defaultValue: item.paths.join('\n') })),
                field(key('branch'), item.hard?.branch, t('review.onlyBranch'))),
              !source?.toolResult && !file && label(manual ? t('review.manualQuote') : t('review.quote'),
                h('textarea', { name: key('user_quote'), rows: 2, defaultValue: item.user_quote, maxLength: 4096 })),
              !checkGuidance && guidance?.files?.length > 0 && guidanceCheck(),
              !local && (file || checkGuidance) && h('details', { 'data-file-exception': true, open: error?.code === 'needs_clarification' || undefined },
                h('summary', null, t('review.fileException')), exceptionFields()),
              !file && !hasRelation && rules.length > 0 && h('details', { 'data-review-relationship': true, open: error?.code === 'needs_resolution' || undefined },
                h('summary', null, t('review.related')), relationships())))))
    }
    function reviewRows(data, items) {
      return data.getAll('selected').map(value => {
        const index = Number(value)
        const original = items[index]
        const get = (name, fallback = '') => String(data.get(index + '-' + name) ?? fallback).trim()
        const quote = data.get(index + '-user_quote')
        // Textareas normalize line endings. Keep the exact evidence when its displayed text is unchanged.
        const userQuote = quote === null || quote === original.user_quote.replace(/\r\n?/g, '\n') ? original.user_quote : String(quote)
        const relation = get('relationship')
        const split = relation.lastIndexOf('@')
        return { index, changes: {
          when: get('when', original.when), action: get('action', original.action), user_quote: userQuote,
          exceptions: get('exceptions', original.exceptions), paths: pathsFrom(get('paths', original.paths.join('\n'))),
        }, branch: get('branch', original.hard?.branch) || null, ...(relation === 'coexist' ? { coexist: true } : {}),
        ...(split < 0 ? {} : { replace: { id: relation.slice(0, split), rev: Number(relation.slice(split + 1)) } }),
        ...(get('guidanceReviewed') && { guidanceReviewed: true }),
        ...(get('environment') ? { exception: { environment: get('environment'), scope: get('scope'),
          commands: { present: get('present').split(/\s+/u).filter(Boolean), absent: get('absent').split(/\s+/u).filter(Boolean) } } } : {}) }
      })
    }
    function Card({ ctl, proposal, rules, memoryEnabled, scope, projectName, query, readOnly, announce }) {
      const batch = proposal.items.length > 1
      const [seenRevision, setSeenRevision] = useState(proposal.revision)
      const changed = seenRevision !== proposal.revision
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(null)
      async function submit(event) {
        event.preventDefault()
        const form = event.currentTarget
        const reject = event.nativeEvent.submitter?.value === 'reject'
        const selections = reject ? [] : reviewRows(new FormData(form), proposal.items)
        if (!reject && changed) return
        if (!reject && selections.length === 0) { setError({ message: t('review.empty') }); return }
        if (busy || readOnly) return
        setBusy(true)
        setError(null)
        try {
          assertAccepted(await ctl.call('review', {
            id: proposal.id, revision: proposal.revision, digest: proposal.digest, selections,
          }))
          announce(t(reject ? 'review.ignored' : 'review.remembered', { count: reject ? proposal.items.length : selections.length }))
        } catch (e) {
          const code = e.code === 'review_failed' ? e.message : e.code || e.message
          setError({ message: uiError(e), code })
        } finally { setBusy(false); ctl.refresh() }
      }
      return h('form', { onSubmit: submit, tabIndex: -1, 'aria-label': t('review.title'), 'data-memory-card': proposal.id },
        batch && h('div', { className: 'dpm-review-batch' },
          h('p', { className: 'dpm-meta' }, h(ScopeLabel, { scope, projectName })),
          h('p', null, t('review.batchHint'))),
        memoryEnabled === false && h('p', { role: 'note' }, t('review.enable')),
        changed && h('p', { role: 'alert' }, t('review.changed'), ' ',
          h('button', { type: 'button', onClick: () => setSeenRevision(proposal.revision) }, t('review.checked'))),
        proposal.items.map((item, index) => h(Row, { key: proposal.digest + ':' + index, index, item,
          rules, source: proposal.source, batch, scope, projectName, query, readOnly: readOnly || busy, error })),
        error && h('p', { role: 'alert' }, error.message),
        h('footer', { className: 'dpm-actions dpm-review-actions' },
          h('button', { type: 'submit', value: 'accept', disabled: readOnly || busy || changed || proposal.items.every(reviewBlocked) },
            t(batch ? 'review.confirmBatch' : 'review.confirm')),
          h('button', { type: 'submit', formNoValidate: true, value: 'reject', disabled: readOnly || busy },
            t(batch ? 'review.rejectBatch' : 'review.reject'))))
    }
    // The DSH settings shell shares its root store between the sidebar and shortcut.
    let requestedReview
    function Inbox({ ctl, sessionId }) {
      const view = useSyncExternalStore(ctl.subscribe, ctl.getSnapshot)
      if (!view.ready) return null
      const pending = view.proposals.filter(p => p.state === 'pending')
      if (!pending.length) return null
      const count = pending.reduce((total, p) => total + p.count, 0)
      const message = t(count === 1 ? 'review.hintOne' : 'review.hintMany', { count })
      const shell = (ctx.slots.entriesOfSlot?.('sidebar.settings') || ctx.slots.entries('sidebar.settings'))[0]
      const openSection = shell?.store?.create?.()?.actions?.openSection
      return openSection ? h('button', { type: 'button', 'data-memory-inbox': true, className: 'dpm-review-hint',
        onClick: () => {
          requestedReview = { sessionId, root: view.context.root, projectKey: view.context.projectKey, id: pending[0].id }
          openSection(section)
        } }, message, ' · ', h('span', null, t('review.hintOpen'))) :
        h('span', { className: 'dpm-review-hint' }, message, ' · ', t('review.hintPath'))
    }
    function topicLabel(topic) {
      return topic
    }
    function subjectLabel(subject) {
      if (subject === 'self') return t('subject.self')
      if (subject === 'project') return t('subject.project')
      return subject
    }
    // All chat footers share one stylesheet, including when a long conversation is restored.
    ctx.effect(() => {
      const style = document.createElement('style')
      style.textContent = `
        .dpm-review-hint {
          -webkit-app-region:no-drag;color:var(--dsw-alias-label-secondary, GrayText);
          font:inherit;font-size:12px;line-height:1.5;
        }
        button.dpm-review-hint {border:0;background:none;padding:4px 6px;border-radius:4px;cursor:pointer}
        .dpm-review-hint span {text-decoration:underline;text-underline-offset:3px}
        .dpm-review-hint:focus-visible {outline:2px solid currentColor}
        .dpm-turn-panel {
          --turn-ink: var(--dsw-alias-label-primary, CanvasText);
          --turn-muted: var(--dsw-alias-label-secondary, GrayText);
          box-sizing:border-box;max-inline-size:36rem;min-inline-size:0;margin-block:4px;
          padding:0;border:0;background:transparent;color:var(--turn-ink);font:inherit;font-size:13px;line-height:1.55;
        }
        .dpm-turn-panel:not([open]) {inline-size:fit-content;max-inline-size:100%}
        .dpm-turn-panel :is(p,ul) {margin:0}
        .dpm-turn-panel>summary {
          display:flex;align-items:center;gap:7px;inline-size:fit-content;max-inline-size:100%;min-block-size:28px;
          box-sizing:border-box;padding:2px 4px;border-radius:4px;color:var(--turn-muted);
          cursor:pointer;list-style:none;font-weight:550;
        }
        .dpm-turn-panel>summary::-webkit-details-marker {display:none}
        .dpm-turn-panel>summary svg {flex:none}
        .dpm-turn-counts {font-size:12px;font-weight:400}
        .dpm-turn-panel>summary::after {
          content:"";flex:none;width:6px;height:6px;border:solid currentColor;border-width:0 1.5px 1.5px 0;
          transform:rotate(-45deg);
        }
        .dpm-turn-panel[open]>summary::after {transform:rotate(45deg)}
        .dpm-turn-panel summary:hover,.dpm-turn-panel button:hover {color:var(--turn-ink)}
        .dpm-turn-panel :is(summary,button):focus-visible {outline:2px solid currentColor;outline-offset:1px}
        .dpm-turn-body {padding-block:2px 6px;padding-inline:29px 4px;overflow-wrap:anywhere}
        .dpm-turn-body>p {color:var(--turn-muted);margin-block:4px}
        .dpm-turn-body>[data-memory-saved]:not(:first-child) {margin-block-start:14px}
        .dpm-turn-body [data-memory-saved]>strong {font-size:12px;font-weight:600}
        .dpm-turn-body [data-memory-saved-entry] {margin-block-start:5px}
        .dpm-saved-head {
          display:flex;align-items:baseline;flex-wrap:wrap;column-gap:10px;
        }
        .dpm-saved-head>span {font-weight:550}
        .dpm-turn-body .dpm-saved-content {margin-block-start:2px;white-space:pre-wrap}
        .dpm-turn-panel button {
          min-block-size:24px;padding:0 2px;border:0;border-radius:3px;background:transparent;
          font:inherit;font-size:12px;color:var(--turn-muted);cursor:pointer;text-decoration:underline;text-underline-offset:3px;
        }
        .dpm-turn-panel button:disabled {opacity:.5;cursor:default}
        .dpm-receipt-list {margin-block-start:8px}
        .dpm-receipt-item {margin:0;padding:0;border:0;background:transparent;min-width:0}
        .dpm-receipt-item>summary {
          display:grid;grid-template-columns:minmax(0,1fr) auto 7px;align-items:center;column-gap:8px;
          padding:6px 4px 6px 0;list-style:none;cursor:pointer;border-radius:3px;
        }
        .dpm-receipt-item>summary::-webkit-details-marker {display:none}
        .dpm-receipt-item>summary::after {
          content:"";width:5px;height:5px;box-sizing:border-box;border:solid var(--turn-muted);
          border-width:0 1.5px 1.5px 0;transform:rotate(-45deg);
        }
        .dpm-receipt-item[open]>summary::after {transform:rotate(45deg)}
        .dpm-receipt-item>summary strong {font-weight:600}
        .dpm-receipt-item-meta,.dpm-request-count,.dpm-request-ref {font-size:12px;color:var(--turn-muted)}
        .dpm-receipt-item-meta {display:block}
        .dpm-request-count {white-space:nowrap}
        .dpm-receipt-history {list-style:none;margin:0;padding:0;padding-inline-start:12px}
        .dpm-receipt-history li {margin-block:4px 8px}
        .dpm-receipt-history strong {font-size:12px;font-weight:600}
        .dpm-turn-body .dpm-request-ref {margin-block:4px 10px;padding-inline-start:12px}
        .dpm-turn-body code {font:inherit;font-family:ui-monospace,monospace}
        .dpm-answer-sources {display:grid;gap:4px;margin-block:6px;color:var(--dsw-alias-label-secondary, GrayText);font:inherit;font-size:13px}
        .dpm-answer-sources:empty {display:none}
        .dpm-answer-sources button,.dpm-answer-sources summary {cursor:pointer}
        .dpm-answer-sources button {border:0;background:transparent;padding:2px 0;color:inherit;font:inherit;text-decoration:underline;text-underline-offset:3px}
        .dpm-answer-sources :is(button,summary):focus-visible {outline:2px solid currentColor;outline-offset:2px}
        .dpm-answer-sources time {margin-inline-start:.6em}
        .dpm-answer-sources blockquote {margin:.25em 0;padding-inline-start:.75em;border-inline-start:2px solid currentColor;white-space:pre-wrap;overflow-wrap:anywhere}
      `
      document.head.append(style)
      return () => style.remove()
    })
    function SavedContent({ ctl, id, rev }) {
      const [reply, setReply] = useState()
      const [retry, setRetry] = useState(0)
      useEffect(() => {
        const abort = new AbortController()
        ctl.call('manage', { op: 'read', args: { id, rev } }, abort.signal)
          .then(({ result }) => {
            if (result?.status) throw Error(result.status)
            if (!abort.signal.aborted) setReply({ ctl, id, rev, result })
          })
          .catch(error => { if (!abort.signal.aborted) setReply({ ctl, id, rev, error }) })
        return () => abort.abort()
      }, [ctl, id, rev, retry])
      if (reply?.ctl !== ctl || reply.id !== id || reply.rev !== rev)
        return h('p', { role: 'status' }, t('loading'))
      if (reply.error) return h('p', { role: 'alert' }, uiError(reply.error), ' ',
        h('button', { type: 'button', onClick: () => setRetry(n => n + 1) }, t('reload')))
      return h('p', { className: 'dpm-saved-content' }, memoryStatement(reply.result, t('language')))
    }
    function Saved({ ctl, items, open, readOnly, memoryEnabled }) {
      const [busy, setBusy] = useState(() => new Set())
      const [error, setError] = useState('')
      const mark = (id, on) => setBusy(current => {
        const next = new Set(current)
        if (on) next.add(id)
        else next.delete(id)
        return next
      })
      async function undo(item, button, reason) {
        if (busy.has(item.id)) return
        const summary = button.matches(':focus-visible') && button.closest('details')?.querySelector('summary')
        mark(item.id, true)
        setError('')
        try {
          await ctl.call('manage', { op: 'undo', args: { id: item.id, rev: item.rev, reason } })
          if (summary?.isConnected && (document.activeElement === document.body || document.activeElement === button))
            summary.focus({ preventScroll: true })
        } catch (e) {
          setError(uiError(e))
        } finally {
          mark(item.id, false)
          ctl.refresh()
        }
      }
      return h('section', { 'data-memory-saved': true, 'aria-label': t('turnReceipts.savedHeading') },
        h('strong', null, t('turnReceipts.savedHeading')),
        items.map(item => {
          const topic = item.topic || t('memory')
          const undoLabel = item.hasPrevious ? t('saved.restore') : t('withdraw')
          const scope = item.scope === 'profile' ? t('scope.global') : t('scope.project')
          const detail = scope + ' · ' + (!memoryEnabled ? t('memoryDisabled') : item.usage === 'on_demand' ? t('usage.onDemand') : t('usage.proactive'))
          return h('div', { key: item.id + '@' + item.rev, 'data-memory-saved-entry': item.id },
            h('div', { className: 'dpm-saved-head' },
              h('span', { title: detail }, t(item.rev === 1 ? 'saved.remembered' : 'saved.updated', { topic })),
              !item.reviewed && h('button', { type: 'button', disabled: readOnly || busy.has(item.id),
                'data-memory-undo': item.id, 'aria-label': t('saved.undo', { action: undoLabel, topic }),
                'aria-description': detail, onClick: event => undo(item, event.currentTarget) }, undoLabel),
              !item.reviewed && item.canMarkOneTime && h('button', { type: 'button', disabled: readOnly || busy.has(item.id),
                title: t(item.hasPrevious ? 'saved.oneTimeRestore' : 'saved.oneTimeWithdraw'),
                'aria-label': t('saved.undo', { action: t('saved.oneTime'), topic }),
                onClick: event => undo(item, event.currentTarget, 'one_time') }, t('saved.oneTime'))),
            open && h(SavedContent, { ctl, id: item.id, rev: item.rev }))
        }),
        error ? h('p', { role: 'alert' }, error) : null)
    }
    const receiptSignals = ['hint', 'body', 'cited', 'executed']
    function ReceiptList({ requests, rules }) {
      const byVersion = new Map()
      for (const { step, retry, entries } of requests) {
        for (const entry of entries) {
          const ref = entry.id + '@' + entry.rev
          if (!byVersion.has(ref)) byVersion.set(ref, { id: entry.id, rev: entry.rev, ref, signals: new Set(), history: [] })
          const item = byVersion.get(ref)
          if (entry.body && entry.topic) item.title = entry.topic
          const signals = receiptSignals.filter(key => entry[key])
          for (const key of signals) item.signals.add(key)
          item.history.push({ step, retry, signals })
        }
      }
      // Older or restricted revisions may have no display title. Never label them from a newer revision.
      const rulesByVersion = new Map(rules.map(rule => [rule.id + '@' + rule.rev, rule]))
      const titleCounts = new Map()
      for (const item of byVersion.values()) {
        const rule = rulesByVersion.get(item.ref)
        if (!item.title && item.signals.has('body') && rule?.usage === 'proactive' && rule.sensitive === false && rule.action) {
          const characters = Array.from(memoryStatement(rule, t('language')).replace(/\s+/gu, ' '))
          item.title = characters.slice(0, 64).join('') + (characters.length > 64 ? '…' : '')
        }
        item.shortId = item.id.replace(/^mem-/, '').slice(0, 8)
        item.title ||= t('turnReceipts.unnamed', { id: item.shortId })
        titleCounts.set(item.title, (titleCounts.get(item.title) || 0) + 1)
      }
      return h('div', { className: 'dpm-receipt-list' }, Array.from(byVersion.values(), item => {
        const count = item.history.length
        const summary = [t('turnReceipts.version', { rev: item.rev })]
        if (titleCounts.get(item.title) > 1) summary.push(item.shortId)
        summary.push(t(item.signals.has('body') ? 'turnReceipts.summary.body' : 'turnReceipts.summary.hint'))
        for (const key of ['cited', 'executed'])
          if (item.signals.has(key)) summary.push(t('turnReceipts.summary.' + key))
        return h('details', { key: item.ref, className: 'dpm-receipt-item', 'data-memory-ref': item.ref },
          h('summary', null,
            h('span', null, h('strong', null, item.title), h('span', { className: 'dpm-receipt-item-meta' }, summary.join(' · '))),
            h('span', { className: 'dpm-request-count' }, t(count === 1 ? 'turnReceipts.requests.one' : 'turnReceipts.requests.many', { count }))),
          h('ol', { className: 'dpm-receipt-history' }, item.history.map(({ step, retry, signals }) =>
            h('li', { key: step + '-' + retry, 'data-memory-request': step + '-' + retry },
              h('strong', null, t(retry ? 'turnReceipts.retry' : 'turnReceipts.step', { step, retry })),
              signals.map(key => h('div', { key, 'data-memory-signal': key }, t('turnReceipts.' + key)))))),
          h('p', { className: 'dpm-request-ref' }, t('turnReceipts.revision'), ' ', h('code', null, item.ref)))
      }))
    }
    function RequestReceipts({ ctl, answerSeq, view }) {
      const [reply, setReply] = useState()
      const [reload, setReload] = useState(0)
      useEffect(() => {
        const abort = new AbortController()
        ctl.call('turn-receipts', { answerSeq }, abort.signal)
          .then(({ requests, writes, handoff }) => {
            if (!abort.signal.aborted) setReply({ ctl, answerSeq, view, requests, writes, handoff })
          })
          .catch(error => {
            if (!abort.signal.aborted) setReply({ ctl, answerSeq, view, error })
          })
        return () => abort.abort()
      }, [ctl, answerSeq, view, reload])
      if (reply?.ctl !== ctl || reply.answerSeq !== answerSeq || reply.view !== view)
        return h('p', { role: 'status' }, t('turnReceipts.loading'))
      if (reply.error)
        return h('p', { role: 'alert' }, uiError(reply.error), ' ',
          h('button', { type: 'button', onClick: () => setReload(i => i + 1) }, t('reload')))
      const writes = reply.writes
      return h(React.Fragment, null,
        reply.handoff && h('section', { 'data-handoff-received': reply.handoff.id },
          h('strong', null, t('handoff.received')), h('div', null, reply.handoff.goal),
          reply.handoff.agreements.map(ref => h('div', {key:ref.id}, ref.topic || ref.id, ' · ', t('turnReceipts.version', {rev:ref.rev})))),
        writes && h('section', { 'data-memory-write-attempts': writes.attempts },
          h('strong', null, t('turnReceipts.attempts', { count: writes.attempts })),
          writes.measured > 0 && h('div', null, t('turnReceipts.comparisons', {
            count: writes.interpretation + writes.repositoryGuidance, interpretation: writes.interpretation, guidance: writes.repositoryGuidance })),
          writes.measured < writes.attempts && h('div', null, t('turnReceipts.unmeasured', { count: writes.attempts - writes.measured })),
          writes.failures.length > 0 && h('ul', null, writes.failures.map(({ attempt, item, reason }) =>
            h('li', { key: attempt + '/' + item }, t(item ? 'turnReceipts.failedItem' : 'turnReceipts.failedCall',
              { attempt, item, reason: t('turnReceipts.reason.' + reason) }))))),
        reply.requests.length ? h(ReceiptList, { requests: reply.requests, rules: view.rules })
          : h('p', { role: 'status' }, t('turnReceipts.empty')))
    }
    function TurnReceipts({ ctl, answerSeq, view, saved }) {
      const [open, setOpen] = useState(false)
      const added = saved.filter(item => item.rev === 1)
      const updated = saved.filter(item => item.rev > 1)
      const counts = [
        added.length && t('turnReceipts.added', { count: added.length }),
        updated.length && t('turnReceipts.updated', { count: updated.length }),
      ].filter(Boolean).join(' · ')
      return h('details', { className: 'dpm-turn-panel', 'data-memory-turn-receipts': answerSeq ?? '',
        onToggle: e => setOpen(e.currentTarget.open) },
        h('summary', null, h(MemoryBondLogo, { size: 18 }), h('span', null, t('turnReceipts.title')),
          counts && h('span', { className: 'dpm-turn-counts' }, counts)),
        h('div', { className: 'dpm-turn-body' },
          open && answerSeq !== undefined && h(React.Fragment, null,
            h('p', null, t('turnReceipts.description')),
            h(RequestReceipts, { ctl, answerSeq, view })),
          saved.length > 0 && h(Saved, { ctl, items: updated.concat(added), open,
            readOnly: view.context?.readOnly, memoryEnabled: view.memoryEnabled })))
    }
    function AnswerSource({ item, reopen, multiple }) {
      const origin = item.source
      const sessionId = origin?.session_id
      const availability = useSyncExternalStore(subscribeSourceLinks, () => sessionId ? sourceLinkState(sessionId) : 'unavailable')
      const [state, setState] = useState('idle')
      const canOpen = item.evidence === 'verified_user_quote' && availability === 'available'
      // New answers link the model's own phrase in the host's Markdown body.
      // An archived source can still offer its retained excerpt below.
      if (canOpen && item.citationTarget) return null
      const at = canOpen && !item.citationFallback && Number.isFinite(origin.time) ? new Date(origin.time) : null
      const title = canOpen && [origin.title, item.quote].filter(Boolean).join(' · ')
      async function open() {
        if (state === 'opening') return
        setState('opening')
        try {
          const fresh = await reopen(item)
          if (!fresh || sourceLinkState(sessionId) !== 'available') { setState('error'); return }
          await openSource(fresh.source, fresh.quote)
          setState('idle')
        } catch { setState('error') }
      }
      if (!canOpen) {
        if (!item.quote || availability === 'loading' ||
            !['verified_user_quote', 'retained_quote', 'confirmed_wording'].includes(item.evidence)) return null
        return h('details', null, h('summary', null, t(item.evidence === 'confirmed_wording'
          ? 'source.confirmed' : 'source.revisitExcerpt')),
          h('blockquote', null, item.quote), h('small', null, t(availability === 'archived'
            ? 'source.conversationArchived' : 'source.conversationUnavailable')))
      }
      return h('div', null,
        h('button', { type: 'button', 'data-memory-open-source': true, title: title || undefined,
          onClick: open, disabled: state === 'opening' },
          multiple && origin.title ? t('source.revisitNamed', { title: origin.title }) : t('source.revisitConversation')),
        at && h('time', {dateTime: at.toISOString()}, at.toLocaleString(t('language'), {dateStyle:'medium', timeStyle:'short'})),
        state === 'error' && h('span', { role:'alert' }, ' ', t('source.openFailed')))
    }
    function AnswerSources({ ctl, answerSeq, view, tail }) {
      const [visible, setVisible] = useState(false)
      const [reply, setReply] = useState()
      const active = React.useRef(null)
      const context = view.context
      // Only consult the sources for answers near the viewport when restoring a long chat.
      useEffect(() => {
        const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting), {rootMargin:'300px'})
        observer.observe(tail.current)
        return () => observer.disconnect()
      }, [tail])
      useEffect(() => {
        if (!visible || !context) return
        const request = new AbortController()
        active.current = request
        ctl.call('answer-sources', { answerSeq, expectedContext: context }, request.signal)
          .then(({ sources }) => {
            if (!request.signal.aborted) setReply({ request, sources })
          }).catch(() => { if (!request.signal.aborted) setReply(null) })
        return () => { request.abort(); active.current = null }
      }, [ctl, answerSeq, context, visible, view.version])
      if (!visible || !reply?.sources?.length || active.current !== reply.request) return null
      async function reopen(previous) {
        const request = reply.request
        const { sources } = await ctl.call('answer-sources', { answerSeq, expectedContext: context }, request.signal)
        if (request.signal.aborted) return
        setReply({ request, sources })
        return sources.find(row => row.scope === previous.scope && row.id === previous.id && row.rev === previous.rev &&
          row.evidence === 'verified_user_quote' && row.quote === previous.quote &&
          row.source?.session_id === previous.source.session_id && row.source.seq === previous.source.seq &&
          row.source.turn === previous.source.turn && row.source.start === previous.source.start &&
          row.source.end === previous.source.end)
      }
      // Two inline phrases can point at the same revision. It needs only one
      // footer entry if the original chat later becomes unavailable.
      const byVersion = new Map(reply.sources.map(item => [item.scope + '/' + item.id + '@' + item.rev, item]))
      return h('div', { className:'dpm-answer-sources', 'data-memory-answer-sources': answerSeq },
        Array.from(byVersion, ([key, item]) => h(AnswerSource, {key, item, reopen, multiple:byVersion.size > 1})))
    }
    function Tail({ turn, seq, ctl }) {
      const view = useSyncExternalStore(ctl.subscribe, ctl.getSnapshot)
      const tail = React.useRef(null)
      if (!view.ready || !turn.end) return null
      const saved = (view.saved || []).filter(item => Number(item.turnId) === turn.turn)
      for (const proposal of view.proposals) {
        if (proposal.state !== 'confirmed' || Number(proposal.turnId) !== turn.turn) continue
        for (const entry of proposal.entries) {
          const rule = view.rules.find(rule => rule.id === entry.id && rule.rev === entry.rev)
          if (rule) saved.push({ id: rule.id, rev: rule.rev, scope: rule.scope, topic: rule.topic, usage: rule.usage, reviewed: true })
        }
      }
      // Without a durable closing reply, DSH passes the turn-end sequence in this same slot.
      const finalNode = turn.data?.get('turn-tail')?.closing?.finalNode
      const hasAnswer = finalNode?.messageId !== undefined && finalNode.seq === seq
      if (!saved.length && !hasAnswer) return null
      return h('div', { ref: tail, 'data-project-memory-turn': turn.turn },
        hasAnswer && view.memoryEnabled && h(AnswerSources, {key:'sources-' + seq, ctl, answerSeq:seq, view, tail}),
        h(TurnReceipts, { key: seq, ctl, answerSeq: hasAnswer ? seq : undefined, view, saved }))
    }
    // Small monochrome interface glyphs inherit the host palette and text size.
    function memoryIcon(name) {
      return h('span', { className: 'dpm-icon dpm-icon-' + name, 'aria-hidden': true })
    }
    const backupPaths = {
      history: 'M3.5 10a8.5 8.5 0 1 1 .6 6 M3 4v6h6 M12 7v5l3 2',
      calendar: 'M5 5h14a1 1 0 0 1 1 1v14H4V6a1 1 0 0 1 1-1z M4 10h16 M8 3v4 M16 3v4 M8 14h3 M8 17h6',
      folder: 'M3 7a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
      user: 'M16 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0 M4 20a8 7 0 0 1 16 0',
      lock: 'M7 10V7a5 5 0 0 1 10 0v3 M5 10h14v11H5z M12 14v3',
      download: 'M12 3v12m-5-5 5 5 5-5 M4 16v4h16v-4',
      upload: 'M12 16V4m-5 5 5-5 5 5 M4 16v4h16v-4',
      file: 'M5 3h9l5 5v13H5z M14 3v6h5 M8 14h8 M8 17h5',
      check: 'm4 12 5 5L20 6', close: 'm6 6 12 12 M18 6 6 18', chevron: 'm9 5 7 7-7 7', back: 'm10 5-7 7 7 7 M4 12h16',
      eye: 'M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z M14.5 12a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0',
      'eye-off': 'm3 3 18 18 M9 5.5c6-2 11 4 13 6.5a22 22 0 0 1-4 4 M6 7a20 20 0 0 0-4 5s4 7 10 7c1 0 2-.2 3-.5',
      refresh: 'M4 9a8 8 0 0 1 14-3l2 3 M20 4v5h-5 M20 15a8 8 0 0 1-14 3l-2-3 M4 20v-5h5',
      trash: 'M3 6h18 M9 6V3h6v3 M6 6l1 15h10l1-15 M10 10v7 M14 10v7',
      alert: 'M12 3 1.8 20h20.4z M12 9v4 M12 16v.5',
      branch: 'M6 8v8 M8.5 5.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0 M8.5 18.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0 M20.5 6.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0 M18 9c0 6-6 6-12 7',
      edit: 'm14 5 5 5 M4 20l5-1 12-12-4-4L5 15z',
      terminal: 'm4 6 6 6-6 6 M13 18h7',
      copy: 'M8 8h12v13H8z M16 5V3H4v14h1',
    }
    function backupIcon(name, size = 18) {
      return h('svg', { width:size, height:size, viewBox:'0 0 24 24', fill:'none', stroke:'currentColor',
        strokeWidth:1.65, strokeLinecap:'round', strokeLinejoin:'round', 'aria-hidden':true, focusable:false },
        h('path', {d:backupPaths[name]}))
    }
    const managerCss = `
      .dpm-settings {
        --dpm-ink: var(--dsw-alias-label-primary, CanvasText);
        --dpm-muted: var(--dsw-alias-label-tertiary, GrayText);
        --dpm-line: var(--dsw-alias-border-l2, color-mix(in srgb, CanvasText 14%, Canvas));
        --dpm-soft: var(--dsw-alias-bg-module-platform, color-mix(in srgb, CanvasText 5%, Canvas));
        --dpm-hover: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, CanvasText 9%, Canvas));
        --dpm-surface: var(--dsw-alias-bg-layer-2, Canvas);
        --dpm-primary: var(--dsw-alias-brand-primary, CanvasText);
        --dpm-on-primary: var(--dsw-alias-label-primary-inverted, Canvas);
        --dpm-divider: var(--dsh-hairline-width, 1px) solid var(--dpm-line);
        --dpm-radius: var(--dsw-radius-md, 12px);
        --dpm-radius-sm: var(--dsw-radius-sm, 8px);
        min-width: 0;
        color: var(--dpm-ink);
        font: inherit;
        font-size: 14px;
        line-height: 22px;
        container-type: inline-size;
      }
      .dpm-manager, .dpm-pane, .dpm-manage {width:100%;min-width:0}
      .dpm-pages {display:flex;align-items:center;justify-content:center;gap:12px;padding-block:12px;font-size:13px}
      .dpm-manager *, .dpm-manager *::before, .dpm-manager *::after {box-sizing:border-box}
      .dpm-manager :is(h2,h3,h4,p,ul) {margin:0}
      .dpm-manager ul {list-style:none;padding:0}
      .dpm-manager :is(button,summary,input,select,textarea) {font:inherit;color:inherit}
      .dpm-manager button, .dpm-manager summary, .dpm-manager select {cursor:pointer}
      .dpm-manager button {
        display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:32px;padding:4px 11px;
        border:0;border-radius:var(--dpm-radius-sm);background:var(--dpm-soft);font-size:13px;line-height:20px;
      }
      .dpm-manager :is(button,input,select,textarea,summary):focus-visible {
        outline:2px solid var(--dsw-alias-border-selected, currentColor);outline-offset:2px;
      }
      .dpm-manager button:disabled, .dpm-manager input:disabled {opacity:.5;cursor:default}
      .dpm-manager :is(.dpm-primary,[data-memory-card] button[value=accept]) {
        background:var(--dpm-primary);color:var(--dpm-on-primary);
      }
      .dpm-manager .dpm-danger, .dpm-manager [role=alert] {color:var(--dpm-ink)}
      .dpm-manager [role=alert] {font-size:13px}
      .dpm-manager select, .dpm-manager textarea, .dpm-manager [data-memory-card] input:not([type=checkbox]) {
        min-width:0;max-width:100%;padding:6px 10px;border:var(--dpm-divider);border-radius:var(--dpm-radius-sm);
        background:var(--dpm-surface);color:var(--dpm-ink);
      }
      .dpm-setting-row {
        display:flex;align-items:center;justify-content:space-between;gap:16px;
        padding:16px 0;border-bottom:var(--dpm-divider);
      }
      .dpm-setting-copy {flex:1;min-width:0}
      .dpm-setting-title, .dpm-text {display:block;font-size:14px;font-weight:400;line-height:22px}
      .dpm-setting-desc, .dpm-muted, .dpm-meta {
        color:var(--dpm-muted);font-size:12px;line-height:18px;overflow-wrap:anywhere;
      }
      .dpm-setting-desc {display:block;margin-top:4px}
      .dpm-comparison {display:grid;gap:8px;padding-block:10px}
      .dpm-comparison label {display:flex;align-items:baseline;gap:8px;cursor:pointer}
      .dpm-comparison input {flex:none}
      .dpm-backup {
        --mb-muted:var(--dsw-alias-label-secondary,var(--dpm-muted));
        --mb-focus:color-mix(in srgb,var(--dpm-ink) 60%,var(--dpm-surface));
        min-width:0;color:var(--dpm-ink);padding-block:4px 16px;
      }
      .dpm-backup svg {flex:none}
      .dpm-backup .mb-iconbox {display:inline-grid;place-items:center;flex:none;width:24px;color:var(--mb-muted)}
      .dpm-backup [hidden] {display:none!important}
      .mb-workspace {min-width:0;border:var(--dpm-divider);border-radius:var(--dpm-radius);background:var(--dpm-surface)}
      .mb-modes {display:grid;grid-template-columns:repeat(3,minmax(0,1fr));padding-inline:10px;border-bottom:var(--dpm-divider)}
      .dpm-backup .mb-mode {display:flex;align-items:center;justify-content:center;gap:7px;position:relative;
        min-width:0;min-height:43px;padding:7px 6px;border:0;border-radius:0;box-shadow:none;background:transparent;
        color:var(--mb-muted);line-height:17px;text-align:center;text-wrap:balance}
      .dpm-backup .mb-mode:enabled:hover {background:transparent;color:var(--dpm-ink)}
      .dpm-backup .mb-mode[aria-selected=true] {color:var(--dpm-ink);font-weight:600}
      .dpm-backup .mb-mode[aria-selected=true]::after {content:"";position:absolute;inset:auto 8px -1px;
        height:2px;border-radius:2px;background:currentColor}
      .dpm-backup .mb-mode:focus-visible {outline-offset:-4px;border-radius:var(--dpm-radius-sm)}
      .mb-workspace > [role=tabpanel] {min-width:0;padding:16px}
      .mb-workspace > [role=alert] {margin:12px 16px}
      .mb-section {min-width:0;display:grid;gap:12px}
      .mb-caption,.mb-hint {font-size:12px;line-height:1.5;color:var(--mb-muted)}
      .mb-title {font-size:14px;line-height:22px;font-weight:600}
      .mb-field {display:grid;gap:6px;min-width:0}
      .mb-toolbar,.mb-footer {display:flex;align-items:center;gap:8px;flex-wrap:wrap}
      .mb-footer {justify-content:space-between;border-top:var(--dpm-divider);padding-top:13px}
      .dpm-backup .mb-button {background:var(--dpm-surface);border:var(--dpm-divider)}
      .dpm-backup .mb-primary,.dpm-backup .mb-destructive {background:var(--dpm-primary);color:var(--dpm-on-primary);border-color:transparent}
      .dpm-backup :is(.mb-primary,.mb-destructive):enabled:hover {background:var(--dpm-primary);opacity:.88}
      .dpm-backup [role=alert] {border-inline-start:2px solid currentColor;padding-inline-start:9px;color:var(--dpm-ink)}
      .dpm-backup :is(input,select,button,summary):focus-visible {outline:1.5px solid var(--mb-focus);outline-offset:2px}
      .dpm-backup :is(select,button,summary):focus:not(:focus-visible) {outline:none}
      .dpm-backup[data-pointer] :is(select,button,summary):focus {outline:none}
      .dpm-backup input[aria-invalid=true] {box-shadow:inset 0 0 0 1px var(--dpm-ink)}
      .mb-status {display:inline-flex;align-items:center;gap:5px;font-size:12px;font-weight:500;color:var(--mb-muted)}
      .mb-status[data-tone=warning]{font-weight:600;color:var(--dpm-ink)}
      .dpm-backup .mb-dialog {position:fixed;inset:0;margin:auto;width:min(390px,calc(100vw - 32px));max-height:calc(100dvh - 40px);
        padding:20px;border:var(--dpm-divider);border-radius:var(--dpm-radius);background:var(--dpm-surface);
        color:var(--dpm-ink);font:inherit;overflow:auto}
      .mb-dialog::backdrop {background:rgb(0 0 0 / .30)}
      .mb-dialog h3 {margin:0 0 12px;font-size:16px;line-height:24px;font-weight:600}
      .mb-dialog p + .mb-snapshot-facts {margin-top:12px}
      .mb-dialog-actions {display:flex;align-items:center;justify-content:flex-end;flex-wrap:wrap;gap:8px;padding-top:16px}
      .mb-schedule-fields {display:grid;grid-template-columns:minmax(0,1fr);gap:12px}
      .mb-schedule-fields .mb-field {font-size:13px;font-weight:500}
      .mb-schedule-fields .dpm-picker select {width:100%}
      .mb-schedule-cron {display:grid;gap:5px;min-width:0}
      .mb-schedule-cron input,.mb-schedule-cron code {font-family:ui-monospace,monospace}
      .mb-schedule-cron .mb-field input {width:100%;font-variant-numeric:tabular-nums}
      .mb-schedule-preview {border-top:var(--dpm-divider);padding-top:10px;overflow-wrap:anywhere}
      .mb-schedule-preview time {display:block;font-weight:500;font-variant-numeric:tabular-nums}
      .mb-plans {padding-bottom:14px;border-bottom:var(--dpm-divider)}
      .mb-plans-head,.mb-plan-list li,.mb-plan-actions,.mb-plan-summary {display:flex;align-items:center;gap:8px}
      .mb-plans-head,.mb-plan-list li {justify-content:space-between}
      .mb-plan-list li {min-width:0;padding:9px 0}
      .mb-plan-list li+li {border-top:var(--dpm-divider)}
      .mb-plan-list li:first-child {padding-top:0}
      .mb-plan-list li:last-child {padding-bottom:0}
      .mb-plan-info {min-width:0;overflow-wrap:anywhere}
      .mb-plan-summary {flex-wrap:wrap;gap:4px 6px}
      .mb-plan-name,.mb-plan-summary code {max-width:100%;overflow-wrap:anywhere;font-size:13px}
      .mb-plan-summary code {font:12px ui-monospace,monospace}
      .mb-plan-actions {flex:none;flex-wrap:wrap;justify-content:flex-end;max-width:100%;gap:2px}
      .dpm-backup .mb-plan-actions button {color:var(--mb-muted);background:transparent;border:0}
      .dpm-backup .mb-plan-actions button[aria-current=true] {background:var(--dpm-soft);color:var(--dpm-ink)}
      .mb-plan-next {font-variant-numeric:tabular-nums}
      @container(max-width:390px){.mb-plan-list li {flex-wrap:wrap;gap:4px}.mb-plan-actions{margin-inline-start:auto}}
      .dpm-backup fieldset {border:0;padding:0;margin:0;min-width:0}
      .dpm-backup label,.dpm-backup code,.dpm-backup strong {overflow-wrap:anywhere;min-width:0}
      .dpm-backup :is(input[type=password],input[type=text],input[type=number]){min-width:0;max-width:100%;border:var(--dpm-divider);
        border-radius:var(--dpm-radius-sm);padding:7px 10px;background:var(--dpm-surface);color:var(--dpm-ink)}
      @container(max-width:500px){.mb-workspace > [role=tabpanel]{padding:12px}.mb-modes{padding-inline:4px}}
      @container(max-width:360px){.dpm-backup .mb-mode{flex-direction:column;gap:3px;padding:7px 3px;font-size:12px}
        .mb-workspace > [role=tabpanel]{padding:10px}}
      .dpm-pane {padding-top:24px}
      .dpm-records-card {min-width:0}
      .dpm-records-toolbar {
        display:flex;align-items:center;gap:10px;min-width:0;padding:8px 16px;
        border-bottom:var(--dpm-divider);
      }
      .dpm-records-toolbar .dpm-picker {flex:none;max-width:min(38%, 16rem)}
      .dpm-records-count {flex:none;color:var(--dpm-muted);font-size:12px;line-height:18px;font-variant-numeric:tabular-nums}
      .dpm-manage {padding-inline:16px}
      .dpm-records-card > :is([role=alert],[role=status]) {margin:12px 16px}
      .dpm-manage > p[role=status], .dpm-list > p[role=alert] {padding-block:10px}
      .dpm-list > section:last-child > ul > li:last-child {border-bottom:0}
      .dpm-picker {--dpm-picker-ink:var(--dpm-muted);display:inline-flex;align-items:center;position:relative;min-width:0;max-width:100%}
      .dpm-setting-row .dpm-picker {max-width:58%}
      .dpm-picker > .dpm-icon {position:absolute;z-index:1;inset-inline-start:11px;font-size:15px;color:var(--dpm-picker-ink);pointer-events:none}
      .dpm-picker::after {
        content:"";position:absolute;inset-inline-end:12px;top:50%;width:6px;height:6px;
        border-right:1.5px solid var(--dpm-picker-ink);border-bottom:1.5px solid var(--dpm-picker-ink);
        transform:translateY(-75%) rotate(45deg);pointer-events:none;
      }
      .dpm-manager .dpm-picker select {
        appearance:none;field-sizing:content;height:36px;max-width:100%;padding:0 29px 0 11px;
        border:var(--dpm-divider);border-radius:var(--dpm-radius-sm);background:var(--dpm-surface);
        align-items:center;overflow:hidden;white-space:nowrap;font-size:13px;font-weight:500;text-overflow:ellipsis;
      }
      .dpm-manager .dpm-picker:has(> .dpm-icon) select {padding-inline-start:33px}
      .dpm-records-toolbar .dpm-picker select {height:32px;border:0;border-radius:5px;background:transparent;box-shadow:none}
      .dpm-records-toolbar .dpm-picker > .dpm-icon {inset-inline-start:1px}
      .dpm-records-toolbar .dpm-picker:has(> .dpm-icon) select {padding-inline-start:23px}
      .dpm-records-toolbar .dpm-picker:has(> select:open) {--dpm-picker-ink:var(--dpm-ink)}
      .dpm-records-toolbar .dpm-picker:has(> select:open)::after {transform:translateY(-25%) rotate(225deg)}
      @supports (appearance:base-select) {
        .dpm-manager .dpm-picker select.dpm-scope-select, .dpm-scope-select::picker(select) {appearance:base-select}
        .dpm-scope-select::picker-icon {display:none}
        .dpm-manager .dpm-scope-select > button {all:unset;display:block;min-width:0;max-width:100%;pointer-events:none}
        .dpm-scope-select selectedcontent {display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
        .dpm-scope-select::picker(select) {
          position-area:block-end span-inline-end;
          position-try-fallbacks:block-start span-inline-end,block-end span-inline-start,block-start span-inline-start;
          min-inline-size:max(anchor-size(width), 12rem);max-inline-size:min(24rem, 90vw);max-block-size:min(22rem, 65vh);
          overflow:auto;margin-block:4px;padding:5px;border:var(--dpm-divider);border-radius:var(--dpm-radius);
          background:var(--dpm-surface);color:var(--dpm-ink);box-shadow:0 6px 20px rgb(0 0 0 / .12);
          font-size:13px;line-height:20px;
        }
        .dpm-scope-select {--check-width:14px;--check-gap:8px;--option-inset:9px}
        .dpm-scope-select hr {margin:4px var(--option-inset);border:0;border-block-start:var(--dpm-divider)}
        .dpm-scope-select optgroup {margin:2px 0 0;padding:0;font:inherit}
        .dpm-scope-select legend {
          padding:5px var(--option-inset);padding-inline-start:calc(var(--option-inset) + var(--check-width) + var(--check-gap));
          color:var(--dsw-alias-label-secondary,var(--dpm-ink));font:inherit;font-weight:400;
        }
        .dpm-scope-select option {gap:var(--check-gap);min-height:32px;padding:5px var(--option-inset);border-radius:6px;white-space:normal;overflow-wrap:anywhere}
        .dpm-scope-select option::checkmark {inline-size:var(--check-width);flex:none;text-align:center}
        .dpm-scope-select optgroup option {column-gap:calc(var(--check-gap) + 16px)}
        .dpm-scope-select option:checked {background:var(--dpm-soft);font-weight:600}
        .dpm-scope-select option:is(:hover,:focus-visible) {background:var(--dpm-hover)}
        .mb-scope-select::picker(select) {position-area:block-end span-inline-start;justify-self:end;
          box-shadow:0 2px 6px rgb(0 0 0 / .08);border-radius:var(--dpm-radius-sm)}
        .mb-scope-select option:checked {font-weight:500}
      }
      .dpm-settings-group[data-page=memory], .dpm-records-card {
        border:var(--dpm-divider);border-radius:var(--dpm-radius);background:var(--dpm-surface);
      }
      .dpm-settings-head {display:flex;align-items:center;gap:8px;min-width:0;min-height:34px;margin-bottom:12px}
      .dpm-settings-head h2 {font-size:15px;font-weight:600;line-height:22px}
      .dpm-settings-head h2:focus {outline:none}
      .dpm-settings-head button {
        margin-inline-start:-6px;padding:4px 6px;background:transparent;color:var(--dsw-alias-label-secondary,var(--dpm-ink));font-weight:400
      }
      .dpm-settings-head button:focus-visible {outline:2px solid var(--dpm-ink);outline-offset:1px}
      .dpm-settings-head button:hover {color:var(--dpm-ink)}
      .dpm-settings-head svg {flex:none}
      .dpm-settings-head > svg {color:var(--dpm-muted)}
      .dpm-preferences .dpm-setting-row {align-items:flex-start;padding:12px 16px;border:0}
      .dpm-preferences > .dpm-setting-row + .dpm-setting-row {border-top:var(--dpm-divider)}
      .dpm-preferences button.dpm-setting-row {
        display:flex;width:100%;align-items:center;justify-content:space-between;gap:16px;
        text-align:start;background:transparent;border-radius:0 0 var(--dpm-radius) var(--dpm-radius)
      }
      .dpm-preferences button.dpm-setting-row:focus-visible {outline-color:var(--dpm-ink);outline-offset:-2px}
      .dpm-preferences button.dpm-setting-row > svg {flex:none;color:var(--dsw-alias-label-secondary,var(--dpm-ink))}
      .dpm-preferences .dpm-setting-state {padding:12px 16px}
      .dpm-preferences .dpm-setting-title {font-weight:600}
      .dpm-preferences .dpm-setting-desc {margin-top:2px;color:var(--dsw-alias-label-secondary,var(--dpm-muted))}
      .dpm-preferences .dpm-setting-row:has(.dpm-switch:disabled) .dpm-setting-title {color:var(--dpm-muted)}
      .dpm-setting-saving {margin-inline-start:8px;color:var(--dpm-muted);font-size:12px;font-weight:400}
      .dpm-setting-note {
        display:flex;align-items:flex-start;gap:6px;margin-top:6px;color:var(--dpm-muted);
        font-size:12px;line-height:18px;overflow-wrap:anywhere;
      }
      .dpm-setting-note .dpm-icon-clock {font-size:12px;margin-top:3px}
      .dpm-icon-clock::before {content:"";inset:0;border:1px solid;border-radius:50%}
      .dpm-icon-clock::after {content:"";left:46%;top:23%;width:26%;height:33%;border-left:1px solid;border-bottom:1px solid}
      .dpm-setting-feedback {padding:8px 16px;border-top:var(--dpm-divider);font-size:12px;color:var(--dpm-muted)}
      .dpm-setting-value {
        flex:none;font-size:12px;line-height:18px;color:var(--dpm-muted);white-space:nowrap;
        font-variant-numeric:tabular-nums;
      }
      .dpm-setting-value::before {
        content:"";display:inline-block;width:6px;height:6px;margin-inline-end:6px;border-radius:50%;
        background:currentColor;vertical-align:middle;
      }
      .dpm-setting-value[data-semantic-state=ready] {color:var(--dpm-ink)}
      .dpm-switch-control {position:relative;flex:none;width:38px;height:22px}
      .dpm-manager .dpm-switch {
        position:absolute;inset:0;z-index:1;width:100%;height:100%;margin:0;opacity:0;cursor:pointer;
      }
      .dpm-manager .dpm-switch:disabled {opacity:0;cursor:default}
      .dpm-manager .dpm-switch[aria-disabled=true]:enabled {cursor:progress}
      .dpm-switch-track {
        display:block;position:absolute;inset:0;border-radius:999px;corner-shape:round;pointer-events:none;
        background:color-mix(in srgb,var(--dpm-ink) 54%,var(--dpm-surface));transition:background-color .14s ease;
      }
      .dpm-switch-track::after {
        content:"";position:absolute;inset-block-start:3px;inset-inline-start:3px;width:16px;height:16px;
        border-radius:50%;corner-shape:round;background:var(--dpm-on-primary);transition:inset-inline-start .14s ease;
      }
      .dpm-switch:checked + .dpm-switch-track {background:var(--dpm-primary)}
      .dpm-switch:checked + .dpm-switch-track::after {inset-inline-start:19px}
      .dpm-switch:disabled + .dpm-switch-track {filter:grayscale(1);opacity:.4}
      .dpm-switch:focus-visible + .dpm-switch-track {
        outline:2px solid var(--dsw-alias-border-selected,currentColor);outline-offset:3px;
      }
      @media (prefers-reduced-motion:reduce) {
        .dpm-switch-track,.dpm-switch-track::after {transition:none}
      }
      .dpm-manager > [role=status], .dpm-pane > :is([role=alert],[role=status]) {margin-block:16px}
      .dpm-search-wrap {position:relative;display:flex;align-items:center;flex:0 1 14rem;min-width:0;margin-inline-start:auto}
      .dpm-search-wrap > .dpm-icon {position:absolute;inset-inline-start:12px;color:var(--dpm-muted);pointer-events:none}
      .dpm-manager .dpm-search {
        appearance:none;width:100%;min-width:0;height:32px;border:var(--dpm-divider);border-radius:var(--dpm-radius-sm);
        padding:5px 9px;padding-inline-start:35px;background:var(--dpm-surface);font-size:13px;line-height:20px;
      }
      .dpm-search::placeholder {color:var(--dpm-muted)}
      .dpm-search::-webkit-search-cancel-button {display:none}
      .dpm-search-wrap:has(.dpm-clear-search) .dpm-search {padding-inline-end:36px}
      .dpm-search-wrap:has(.dpm-kbd) .dpm-search {padding-inline-end:54px}
      .dpm-kbd {
        position:absolute;inset-inline-end:10px;display:inline-flex;align-items:center;height:21px;padding:0 5px;
        border:var(--dpm-divider);border-radius:5px;font:inherit;font-size:11px;color:var(--dpm-muted);pointer-events:none;
      }
      .dpm-search-wrap:focus-within .dpm-kbd {visibility:hidden}
      @container (max-width:480px) {
        .dpm-kbd {display:none}
        .dpm-search-wrap:has(.dpm-kbd) .dpm-search {padding-inline-end:8px}
      }
      @container (max-width:380px) {
        .dpm-records-toolbar {gap:6px}
        .dpm-records-toolbar .dpm-picker {max-width:36%}
        .dpm-records-count {font-size:11px}
        .dpm-search-wrap > .dpm-icon {inset-inline-start:8px}
        .dpm-manager .dpm-search {padding-inline-start:27px}
      }
      @container (max-width:285px) {
        .dpm-records-toolbar {flex-wrap:wrap}
        .dpm-records-toolbar .dpm-picker {max-width:60%}
        .dpm-search-wrap {flex:1 0 100%}
      }
      .dpm-manager .dpm-clear-search {position:absolute;inset-inline-end:4px;width:28px;min-height:28px;padding:0;background:transparent}
      .dpm-clear-search .dpm-icon {font-size:13px}

      .dpm-section {padding-block-start:8px}
      .dpm-section + .dpm-section {padding-block-start:18px}
      .dpm-section-head {display:flex;align-items:center;gap:7px;padding-block:4px 7px;border-bottom:var(--dpm-divider)}
      .dpm-section-head h4 {font-size:13px;font-weight:600;line-height:20px}
      .dpm-section-head small {
        min-width:19px;padding-inline:5px;border-radius:5px;background:var(--dpm-soft);color:var(--dpm-muted);
        text-align:center;font-size:11px;line-height:18px;font-variant-numeric:tabular-nums;
      }
      .dpm-row, .dpm-pending {padding:12px 0;border-bottom:var(--dpm-divider);overflow-wrap:anywhere}
      .dpm-memory-head {display:flex;align-items:flex-start;justify-content:space-between;gap:8px}
      .dpm-row-copy {min-width:0;flex:1}
      .dpm-text {white-space:pre-wrap;overflow-wrap:anywhere}
      .dpm-row[data-memory-rule], .dpm-row[data-invalid-memory] {padding:0;--dpm-row-indent:20px}
      .dpm-memory-head {padding-block:8px}
      .dpm-manager .dpm-row-toggle {
        display:grid;grid-template-columns:var(--dpm-row-indent) minmax(0,1fr);gap:0;align-items:start;
        flex:1;min-width:0;padding:5px 0;
        background:transparent;text-align:start;color:var(--dpm-ink);
      }
      .dpm-row-toggle::before {
        content:"";width:7px;height:7px;margin:7px 0 0 3px;color:var(--dpm-muted);
        border:solid currentColor;border-width:0 1.5px 1.5px 0;transform:rotate(-45deg);
      }
      .dpm-row-toggle[aria-expanded=true]::before {transform:translateY(-1px) rotate(45deg)}
      .dpm-row-toggle .dpm-row-copy {display:flex;flex-wrap:wrap;align-items:baseline;gap:2px 10px}
      .dpm-row-toggle[aria-expanded=true] .dpm-row-copy {display:grid;grid-template-columns:minmax(0,1fr)}
      .dpm-row-toggle .dpm-text {min-width:0;font-size:15px;font-weight:500;line-height:22px}
      .dpm-row-toggle[aria-expanded=false] .dpm-text {overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .dpm-scope-meta {display:flex;flex-wrap:wrap;align-items:baseline;gap:0 5px;font-size:12px}
      .dpm-scope-label {
        display:inline-block;min-width:0;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
        vertical-align:bottom;
      }
      .dpm-row-detail {margin-inline-start:var(--dpm-row-indent);font-size:13px;line-height:20px}
      .dpm-row-detail blockquote {margin:6px 0;padding:3px 0 3px 10px;
        border-inline-start:2px solid var(--dpm-line);white-space:pre-wrap;overflow-wrap:anywhere}
      .dpm-row-detail .dpm-profile-quote {margin:0;padding:0;border:0}
      .dpm-profile-quote::before {content:open-quote}
      .dpm-profile-quote::after {content:close-quote}
      .dpm-row-detail code {font:12px/1.55 ui-monospace,monospace;overflow-wrap:anywhere}
      .dpm-detail-fields, .dpm-usage-fields {
        display:grid;grid-template-columns:minmax(66px,max-content) minmax(0,1fr);align-items:baseline;gap:9px 10px;margin:0;
      }
      .dpm-detail-fields {padding-block:0 12px}
      .dpm-row-detail :is(.dpm-detail-fields,.dpm-usage-fields) > dt {
        max-inline-size:7.5em;color:var(--dsw-alias-label-secondary,var(--dpm-muted));font-size:13px;font-weight:400;
      }
      .dpm-row-detail :is(.dpm-detail-fields,.dpm-usage-fields) > dd {min-width:0;margin:0}
      .dpm-source-origin {display:inline-flex;align-items:baseline;flex-wrap:wrap;gap:0 5px;color:var(--dpm-muted);font-size:12px}
      .dpm-manager .dpm-source-link {
        min-height:24px;padding:0;border-radius:3px;background:transparent;
        color:var(--dpm-ink);font-size:13px;font-weight:500;
        text-decoration:underline;text-underline-offset:3px;
      }
      .dpm-source-link:hover {text-decoration-thickness:2px}
      .dpm-source-link[aria-busy=true] {cursor:progress}
      .dpm-source .dpm-meta, .dpm-quote-disclosure > summary {
        color:var(--dsw-alias-label-secondary,var(--dpm-muted));font-size:13px;font-weight:400;
      }
      .dpm-quote-disclosure > summary, .dpm-usage > summary {
        display:flex;align-items:center;gap:8px;min-height:24px;list-style:none;border-radius:3px;
      }
      .dpm-quote-disclosure > summary {width:fit-content}
      :is(.dpm-quote-disclosure,.dpm-usage) > summary::-webkit-details-marker {display:none}
      :is(.dpm-quote-disclosure,.dpm-usage) > summary::before {
        content:"";flex:none;width:6px;height:6px;border:solid currentColor;border-width:0 1.5px 1.5px 0;transform:rotate(-45deg);
      }
      :is(.dpm-quote-disclosure,.dpm-usage)[open] > summary::before {transform:translateY(-2px) rotate(45deg)}
      .dpm-usage {border-top:var(--dpm-divider)}
      .dpm-usage > summary {min-height:36px;padding-block:6px;font-size:13px;font-weight:500}
      .dpm-usage-count {margin-inline-start:auto;color:var(--dpm-muted);font-size:12px;font-weight:400;text-align:end}
      .dpm-usage-fields {padding:0 0 15px 14px;gap:5px 10px;font-size:13px}
      .dpm-row-detail > :is(p,strong,blockquote) {display:block;margin-block:10px}
      .dpm-row-detail .dpm-editor {margin:0;padding:14px 0;background:transparent}
      .dpm-row-detail .dpm-editor .dpm-actions, .dpm-row-confirm .dpm-actions {justify-content:flex-end}
      .dpm-row-confirm {display:flex;align-items:center;flex-wrap:wrap;gap:8px 12px;
        margin-block:12px;padding:10px;border:var(--dpm-divider);border-radius:var(--dpm-radius-sm);background:var(--dpm-soft)}
      .dpm-row-confirm p {flex:1 1 14rem}
      .dpm-row-confirm .dpm-actions {margin-inline-start:auto}
      .dpm-row-confirm .dpm-danger {font-weight:600}
      .dpm-actions {display:flex;flex-wrap:wrap;align-items:center;gap:4px}
      .dpm-manager .dpm-tool {
        min-height:30px;padding:4px 6px;background:transparent;color:var(--dsw-alias-label-secondary, var(--dpm-muted));
        font-size:12px;white-space:nowrap;
      }
      .dpm-manager .dpm-row-menu-trigger {flex:none;width:32px;min-height:32px;padding:0}
      .dpm-manager .dpm-row-menu-trigger[aria-expanded=true] {color:var(--dpm-ink);background:var(--dpm-soft)}
      .dpm-row-menu {
        position:fixed;inset:auto;margin:0;min-width:min(10rem, calc(100vw - 16px));max-width:calc(100vw - 16px);
        max-height:min(22rem, 65vh);overflow:auto;padding:4px;border:var(--dpm-divider);border-radius:var(--dpm-radius);
        background:var(--dpm-surface);color:var(--dpm-ink);box-shadow:0 6px 20px rgb(0 0 0 / .12);
      }
      @supports (position-area:block-end span-inline-start) {
        .dpm-row-menu {position-area:block-end span-inline-start;justify-self:end;margin-block:4px;
          max-block-size:min(22rem, 65vh, calc(100% - 8px));position-try-order:most-block-size;
          position-try-fallbacks:flip-block,flip-inline,flip-block flip-inline}
      }
      .dpm-manager .dpm-row-menu button {
        display:flex;width:100%;justify-content:flex-start;padding:5px 10px;border-radius:5px;background:transparent;
        text-align:start;font-weight:400;
      }
      .dpm-row-menu button:focus-visible {outline-offset:-2px;background:var(--dpm-soft)}
      .dpm-row-menu hr {margin:3px 4px;border:0;border-block-start:var(--dpm-divider)}
      .dpm-extra, .dpm-editor {
        margin-top:10px;padding:12px;border-radius:var(--dpm-radius-sm);background:var(--dpm-soft);font-size:13px;
      }
      .dpm-extra p+p, .dpm-extra .dpm-actions, .dpm-extra .dpm-meta {margin-top:6px}
      .dpm-extra blockquote {margin:8px 0;padding-inline:12px;border-inline-start:2px solid var(--dpm-muted);white-space:pre-wrap;overflow-wrap:anywhere}
      .dpm-extra code {font-size:12px;overflow-wrap:anywhere}
      .dpm-editor label {display:block;margin-bottom:8px}
      .dpm-manager textarea {display:block;width:100%;resize:vertical;min-height:60px;margin-top:4px}
      .dpm-manager fieldset {min-inline-size:0}
      .dpm-manager [data-memory-card] {display:grid;gap:8px;font-size:13px;line-height:20px;overflow-wrap:anywhere}
      .dpm-review-item, .dpm-review-fields {display:grid;gap:4px;min-width:0}
      .dpm-manager [data-memory-card], .dpm-review-item {grid-template-columns:minmax(0,1fr)}
      .dpm-review-item + .dpm-review-item {border-block-start:var(--dpm-divider);padding-top:10px}
      .dpm-review-title {font-size:15px;font-weight:500;line-height:22px;white-space:pre-wrap}
      .dpm-review-title code {font:.9em ui-monospace,monospace;padding:1px 3px;border-radius:3px;background:var(--dpm-soft)}
      .dpm-review-note, .dpm-review-batch {color:var(--dsw-alias-label-secondary,var(--dpm-muted))}
      .dpm-review-conditions {display:grid;grid-template-columns:fit-content(9em) minmax(0,1fr);gap:2px 8px;margin:2px 0}
      .dpm-review-conditions dt {color:var(--dpm-muted)}
      .dpm-review-conditions dd {margin:0}
      .dpm-review-fields {border:0;margin:0;padding:0}
      .dpm-review-check {display:flex;align-items:baseline;gap:8px}
      .dpm-review-check input {flex:none;align-self:flex-start;margin:4px 0 0}
      .dpm-review-tools {display:flex;flex-wrap:wrap;align-items:baseline;gap:0 12px}
      .dpm-review-tools > button.dpm-tool, .dpm-review-source > summary {
        min-height:26px;padding:2px 0;font-size:12px;color:var(--dsw-alias-label-secondary,var(--dpm-muted));
      }
      .dpm-review-source[open] {flex-basis:100%}
      .dpm-review-source > summary {width:fit-content}
      .dpm-review-evidence, .dpm-review-editor {margin-block:4px;padding:10px 12px;border-radius:var(--dpm-radius-sm);background:var(--dpm-soft)}
      .dpm-review-evidence blockquote {white-space:pre-wrap;margin:6px 0;padding-inline-start:10px;border-inline-start:2px solid var(--dpm-line)}
      .dpm-review-editor summary {padding-block:4px}
      .dpm-review-actions {gap:8px}
      .dpm-review-actions button {min-width:4em}
      .dpm-review-fields > label, .dpm-review-editor label {min-width:0}
      .dpm-manager [data-memory-card] :is(input:not([type=checkbox]),select) {width:100%}
      .dpm-manager [data-memory-card] input[type=checkbox] {accent-color:var(--dpm-primary)}
      .dpm-mark {padding:0 1px;border-radius:2px;background:var(--dpm-hover);color:inherit;font-weight:600}

      .dpm-empty {
        display:grid;justify-items:center;align-content:center;gap:6px;min-height:160px;padding:24px 8px;text-align:center;
      }
      .dpm-empty-icon {
        display:grid;place-items:center;width:36px;height:36px;margin-bottom:4px;border-radius:var(--dpm-radius);
        background:var(--dpm-soft);color:var(--dpm-muted);
      }
      .dpm-empty-icon .dpm-icon {font-size:18px}
      .dpm-empty-title {font-size:14px;line-height:22px;font-weight:500}
      .dpm-empty-copy {max-width:34rem;color:var(--dpm-muted);font-size:12px;line-height:18px}
      .dpm-empty-action {margin-top:6px}
      .dpm-loading {display:flex;align-items:center;gap:8px;padding-block:18px;color:var(--dpm-muted);font-size:13px}
      .dpm-spinner {
        width:12px;height:12px;border:1.5px solid var(--dpm-line);border-top-color:var(--dpm-primary);
        border-radius:50%;animation:dpm-spin .8s linear infinite;
      }
      @keyframes dpm-spin {to{transform:rotate(360deg)}}
      @media (prefers-reduced-motion:reduce) {.dpm-spinner {animation:none}}
      .dpm-toast {
        position:sticky;bottom:12px;width:fit-content;max-width:100%;margin:8px auto 0;padding:6px 12px;
        border-radius:var(--dpm-radius-sm);background:var(--dpm-primary);color:var(--dpm-on-primary);
        overflow-wrap:anywhere;font-size:13px;line-height:20px;pointer-events:none;
      }
      @media (hover:hover) {
        .dpm-manager button:enabled:hover:where(:not(.dpm-row-toggle,.dpm-scope-select > button,.dpm-source-link)), .dpm-manager summary:hover {background:var(--dpm-hover)}
        .dpm-records-toolbar .dpm-picker:hover {--dpm-picker-ink:var(--dpm-ink)}
        .dpm-row-toggle:hover:not([aria-disabled=true])::before {color:var(--dpm-ink)}
        .dpm-manager :is(.dpm-primary,[data-memory-card] button[value=accept]):enabled:hover {background:var(--dpm-primary);opacity:.88}
      }
      .dpm-icon{display:inline-grid;position:relative;width:1em;height:1em;flex:none;place-items:center;font-size:16px;line-height:1}
      .dpm-icon::before,.dpm-icon::after{position:absolute;box-sizing:border-box}
      .dpm-icon-all::before{content:"";inset:2px 1px;border:1.5px solid;border-radius:2px;background:linear-gradient(currentColor,currentColor) center/100% 1.5px no-repeat}
      .dpm-icon-global::before,.dpm-icon-global::after{content:"";border:1.5px solid;border-radius:50%}
      .dpm-icon-global::before{inset:1px;background:linear-gradient(currentColor,currentColor) center/100% 1px no-repeat}
      .dpm-icon-global::after{inset:1px 30%}
      .dpm-icon-project::before{content:"";inset:27% 1px 7%;border:1.5px solid;border-radius:2px 3px 3px 3px}
      .dpm-icon-project::after{content:"";inset:12% 51% 72% 1px;border:1.5px solid;border-bottom:0;border-radius:2px 3px 0 0}
      .dpm-icon-search::before{content:"";left:1px;top:1px;width:64%;height:64%;border:1.5px solid;border-radius:50%}
      .dpm-icon-search::after{content:"";width:40%;bottom:22%;right:0;border-bottom:1.5px solid;transform:rotate(45deg)}
      .dpm-icon-close::before,.dpm-icon-close::after{content:"";width:78%;border-top:1.5px solid;transform:rotate(45deg)}
      .dpm-icon-close::after{transform:rotate(-45deg)}
      .dpm-icon-more::before{content:"";width:3px;height:3px;background:currentColor;border-radius:50%;box-shadow:-5px 0,5px 0}
      @container (max-width:380px) {
        .dpm-setting-row {gap:10px}
        .dpm-memory-head {gap:6px}
        .dpm-detail-fields,.dpm-usage-fields {grid-template-columns:minmax(54px,max-content) minmax(0,1fr);column-gap:7px}
        .dpm-row-detail :is(.dpm-detail-fields,.dpm-usage-fields) > dt {max-inline-size:6em}
      }
      @container (max-width:260px) {
        .dpm-setting-row:has(select) {align-items:stretch;flex-direction:column;gap:6px}
        .dpm-setting-row .dpm-picker {max-width:100%;align-self:flex-start}
      }
      @media (forced-colors:active) {
        .dpm-manager .dpm-switch, .dpm-manager .dpm-switch:disabled {appearance:auto;opacity:1}
        .dpm-switch-track {display:none}
        .dpm-manager .dpm-picker select, .dpm-manager .dpm-picker select.dpm-scope-select {appearance:auto}
        .dpm-picker::after, .dpm-picker > .dpm-icon {display:none}
        .dpm-manager .dpm-picker:has(> .dpm-icon) select {padding-inline:8px}
        .dpm-scope-select::picker(select) {appearance:auto}
        .dpm-toast {background:Canvas;color:CanvasText;border:1px solid}
      }
    `
    const kindLabels = {
      preference: 'kind.preference',
      rule: 'kind.rule',
      fact: 'kind.fact',
      episode: 'kind.episode',
      reference: 'kind.reference',
      runbook: 'kind.runbook',
      guard: 'kind.guard',
    }
    const proofLabels = {
      anchored: 'proof.anchored',
      unverified: 'proof.unverified',
      pointer: 'proof.pointer',
      observed_success: 'proof.success',
      user_reported: 'proof.reported',
      user_confirmed: 'proof.confirmed',
    }
    function uiError(error) {
      const code = error.code && error.code !== 'review_failed' ? error.code : error.message
      for (const key of ['error.' + code, 'reason.' + code]) {
        if (Object.hasOwn(dictionaries.en, key)) return t(key)
      }
      return t('error.failed', { code })
    }
    function KnowledgeDetail({ knowledge }) {
      if (!knowledge) return null
      const stages = { locate: t('stage.locate'), diagnose: t('stage.diagnose'), repair: t('stage.repair'), verify: t('stage.verify'), basis: t('stage.basis') }
      return h(
        React.Fragment,
        null,
        knowledge.verification && h('p', null, proofLabels[knowledge.verification] ? t(proofLabels[knowledge.verification]) : knowledge.verification),
        knowledge.source && h('p', null, t('knowledge.source'), knowledge.source),
        knowledge.anchors?.length
          ? h(
              'ul',
              { 'aria-label': t('knowledge.anchors') },
              knowledge.anchors.map((a) =>
                h(
                  'li',
                  { key: a.path + ':' + (a.symbol || '') },
                  h('code', null, a.path),
                  a.symbol ? ' · ' + a.symbol : '',
                  a.digest &&
                    h('span', { className: 'dpm-muted', title: a.digest }, ' · ', a.digest.slice(0, 12)),
                ),
              ),
            )
          : null,
        knowledge.match &&
          h('p', null, t('knowledge.command'), h('code', null, knowledge.match.command), ' · ', knowledge.match.workdir),
        knowledge.steps &&
          h(
            'dl',
            null,
            Object.entries(stages)
              .filter(([key]) => knowledge.steps[key])
              .map(([key, name]) =>
                h(React.Fragment, { key }, h('dt', null, name), h('dd', null, knowledge.steps[key])),
              ),
          ),
        knowledge.proof &&
          h('p', null, t('knowledge.success'), h('code', null, knowledge.proof.command), ' · ', knowledge.proof.workdir),
      )
    }
    function sourceLinkState(id) {
      const sessions = ctx.sessions.list.getSnapshot()
      const workspaces = ctx.workspaces.list.getSnapshot()
      if (workspaces.state === 'error') return 'unavailable'
      if (sessions.phase === 'pending' || workspaces.phase === 'pending') return 'loading'
      if (workspaces.archivedSessionIds.includes(id)) return 'archived'
      return sessions.ids.includes(id) ? 'available' : 'unavailable'
    }
    function subscribeSourceLinks(listener) {
      const unsubscribeSessions = ctx.sessions.list.subscribe(listener)
      const unsubscribeWorkspaces = ctx.workspaces.list.subscribe(listener)
      return () => { unsubscribeSessions(); unsubscribeWorkspaces() }
    }
    function SourceEntry({ data, ctl, headRev = data.rev, onRead }) {
      const close = React.useContext(CloseSettings)
      const { id, rev, scope } = data
      const source = data.evidence === 'verified_user_quote' ? data.source : undefined
      const sessionId = source?.session_id
      const turnLabel = React.useId()
      const availability = useSyncExternalStore(subscribeSourceLinks, () => sessionId ? sourceLinkState(sessionId) : 'unavailable')
      const available = availability === 'available' && typeof close === 'function'
      const pending = React.useRef(null)
      const [opening, setOpening] = useState(false)
      const [error, setError] = useState(false)
      const [excerpt, setExcerpt] = useState(null)
      const expanded = !available && availability !== 'loading' && excerpt?.id === id && excerpt.rev === rev &&
        excerpt.scope === scope && excerpt.quote === data.quote
      useEffect(() => {
        setOpening(false)
        setError(false)
        return () => { pending.current?.abort(); pending.current = null }
      }, [ctl, id, rev, headRev, scope, sessionId, source?.seq, source?.turn, data.quote])
      useEffect(() => { if (available || availability === 'loading') setExcerpt(null) }, [available, availability])
      async function open(event) {
        if (pending.current) return
        if (expanded) { setExcerpt(null); return }
        if (available && sourceLinkState(sessionId) !== 'available') return
        const request = new AbortController()
        const trigger = event.currentTarget
        pending.current = request
        setError(false)
        setOpening(true)
        try {
          const args = rev === headRev ? { id, rev } : { id, rev: headRev, sourceRev: rev }
          const { result } = await ctl.call('manage', { op: 'source', args }, request.signal)
          if (request.signal.aborted) return
          const sameQuote = result?.id === id && result.rev === rev && result.scope === scope && result.quote === data.quote &&
            ['verified_user_quote', 'retained_quote'].includes(result.evidence)
          onRead(result, document.activeElement === trigger && (available || !sameQuote))
          if (!sameQuote) return
          const origin = result.evidence === 'verified_user_quote' ? result.source : undefined
          const live = origin?.session_id ? sourceLinkState(origin.session_id) : 'unavailable'
          if (!available) {
            if (live !== 'loading' && (live !== 'available' || typeof close !== 'function')) setExcerpt(result)
          } else if (live === 'available' && origin.session_id === sessionId && origin.seq === source.seq && origin.turn === source.turn) {
            openSource(origin, result.quote)
            close()
          }
        } catch (err) {
          if (!request.signal.aborted) {
            if (['unavailable', 'conflict', 'not_found'].includes(err.code))
              onRead({ status: err.code }, document.activeElement === trigger)
            else setError(true)
          }
        } finally {
          if (pending.current === request) {
            pending.current = null
            setOpening(false)
          }
        }
      }
      if (availability === 'loading') return h('span', { role: 'status', className: 'dpm-muted' }, t('source.loading'))
      return h(React.Fragment, null,
        h('span', { className: 'dpm-source-origin' },
          h('button', { type: 'button', className: 'dpm-source-link', onClick: open,
            'aria-expanded': available ? undefined : expanded,
            'aria-describedby': available && source?.turn != null ? turnLabel : undefined,
            'aria-busy': opening || undefined, 'aria-disabled': opening || undefined }, t(available ? 'source.openConversation' : 'source.viewQuote')),
          available && source.turn != null && h('span', { id: turnLabel, hidden: true }, t('turn', { number: source.turn }))),
        expanded && h('blockquote', { className: 'dpm-profile-quote' }, excerpt.quote),
        error && h('p', { role: 'alert' }, t(available ? 'source.openFailed' : 'source.excerptFailed')))
    }
    function detailField(label, value) {
      return h(React.Fragment, null, h('dt', null, t(label)), h('dd', null, value))
    }
    function RuleSource({ data, ctl, onRead, focusTarget }) {
      if (data.quote && ['verified_user_quote', 'retained_quote'].includes(data.evidence))
        return h(SourceEntry, { key: data.id + '/' + data.rev, data, ctl, onRead })
      if (data.manualEdit) return h(React.Fragment, null, h('span', null, t('source.manualEdit')), ' · ',
        h('span', { className: 'dpm-meta' }, t('source.version', { rev: data.rev })),
        data.sourceRevisions?.length > 0 && h('div', { key: data.rev + '/' + data.sourceRevisions[0] },
          h('span', { className: 'dpm-meta' }, t('source.versionQuote', { rev: data.sourceRevisions[0] })), ' · ',
          h(HistoricalSource, { ctl, rule: data, sourceRev: data.sourceRevisions[0], focusTarget })))
      let status = 'source.none'
      if (data.quote || data.fileImport || data.toolResult) status = 'source.conversationUnavailable'
      else if (data.scope === 'project' && data.hasRetainedQuote) status = 'source.historical'
      return h('span', { className: 'dpm-muted', role: 'status' }, t(status))
    }
    function conditionFields(data, statement) {
      const normalize = value => (value || '').normalize('NFKC').toLowerCase().trim()
      const text = normalize(statement)
      const when = normalize(data.when)
      const exception = normalize(data.exceptions)
      const includesWhen = when && text.includes(when) && (
        /^(?:when|while|before|after|during|if|unless)\b|(?:时|前|后|期间)$/u.test(when) ||
        ['when ' + when, 'during ' + when, 'for ' + when + ',', when + '时', when + '期间'].some(clause => text.includes(clause)))
      const includesException = exception && text.includes(exception) && (
        /^(?:unless|except)\b|^(?:除非|除了|例外)/u.test(exception) ||
        ['exception: ', 'except ', 'unless ', '例外:', '除非', '除了'].some(prefix => text.includes(prefix + exception)))
      return [when && !includesWhen && detailField('detail.when', data.when),
        exception && !includesException && detailField('review.exceptions', data.exceptions)].filter(Boolean)
    }
    function RuleDetail({ data, statement, ctl, onRead, focusTarget, sourceError, sourceLoading }) {
      return h(React.Fragment, null,
        h('dl', { className: 'dpm-detail-fields' },
          ...conditionFields(data, statement),
          data.paths?.length > 0 && detailField('detail.paths',
            data.paths.map(path => h('div', { key: path }, h('code', null, path)))),
          h('dt', null, t('source')), h('dd', { className: 'dpm-source' }, sourceError ?
            h('p', { role: 'alert' }, sourceError) : sourceLoading ?
            h('p', { className: 'dpm-muted', role: 'status' }, t('source.loading')) : h(RuleSource, { data, ctl, onRead, focusTarget })),
          data.localException && detailField('detail.localException', [data.localException.environment, data.localException.scope].join(' · '))),
        h(KnowledgeDetail, { knowledge: data.knowledge }))
    }
    function HistoricalSource({ ctl, rule: { id, rev: headRev, scope }, sourceRev, focusTarget }) {
      const [source, setSource] = useState(null)
      useEffect(() => {
        const request = new AbortController()
        ctl.call('manage', { op: 'source', args: { id, rev: headRev, sourceRev } }, request.signal)
          .then(({ result }) => { if (!request.signal.aborted) setSource(result) })
          .catch(err => { if (!request.signal.aborted) setSource({ status: err.code || err.message }) })
        return () => request.abort()
      }, [ctl, id, headRev, sourceRev])
      if (!source) return h('span', { className: 'dpm-muted', role: 'status' }, t('source.loading'))
      if (source.id !== id || source.rev !== sourceRev || source.scope !== scope || !source.quote ||
          !['verified_user_quote', 'retained_quote'].includes(source.evidence))
        return h('span', { role: 'status', className: 'dpm-muted' }, source.status && source.status !== 'not_found'
          ? uiError(Error(source.status)) : t('source.none'))
      function update(result, linkHadFocus) {
        if (linkHadFocus && result?.evidence !== 'verified_user_quote') focusTarget.current?.focus({ preventScroll: true })
        setSource(result || { status: 'not_found' })
      }
      return h(SourceEntry, { data: source, ctl, headRev, onRead: update })
    }
    function QuoteDisclosure({ ctl, rule, sourceRev, label }) {
      const [open, setOpen] = useState(false)
      const toggle = React.useRef(null)
      return h('details', { className: 'dpm-quote-disclosure', onToggle: event => setOpen(event.currentTarget.open) },
        h('summary', { ref: toggle }, label), open && h(HistoricalSource, { ctl, rule, sourceRev, focusTarget: toggle }))
    }
    function VersionSource({ ctl, rule, sourceRev, single, usageToggle }) {
      return h(React.Fragment, null, h('dt', null, t('source.versionQuote', { rev: sourceRev })),
        h('dd', { 'data-memory-source-rev': sourceRev }, single ? h(HistoricalSource, { ctl, rule, sourceRev, focusTarget: usageToggle }) :
          h(QuoteDisclosure, { ctl, rule, sourceRev, label: t('viewSource') })))
    }
    function UsageSummary({ rule, memoryEnabled, withheld, ctl, sourceRevisions }) {
      const [open, setOpen] = useState(false)
      const toggle = React.useRef(null)
      const usage = rule.usageSignals
      const count = usage?.delivered
      return h('details', { className: 'dpm-usage', 'data-memory-usage': true,
        onToggle: event => { if (event.target === event.currentTarget) setOpen(event.currentTarget.open) } },
        h('summary', { ref: toggle }, h('span', null, t('signals.details')),
          count != null && h('span', { className: 'dpm-usage-count' }, count === 0 ? t('signals.empty') :
            t(count === 1 ? 'signals.delivered.one' : 'signals.delivered.many', { count }))),
        h('dl', { className: 'dpm-usage-fields' },
          !withheld && rule.delivered !== undefined && detailField('signals.session', t(rule.delivered ? 'delivered' : 'undelivered')),
          usage?.opened != null && detailField('signals.opened',
            t(usage.opened === 1 ? 'signals.count.one' : 'signals.count.many', { count: usage.opened })),
          usage?.lastDelivery != null && detailField('signals.last', new Date(usage.lastDelivery).toLocaleDateString(t('language'))),
          !withheld && memoryEnabled && rule.usage === 'proactive' && detailField('detail.index', t(rule.indexed ? 'indexed' : 'overBudget')),
          !withheld && rule.subject && detailField('detail.subject', subjectLabel(rule.subject)),
          !withheld && rule.topic && detailField('detail.topic', topicLabel(rule.topic)),
          detailField('turnReceipts.revision', h('code', null, rule.id, '@', String(rule.rev))),
          open && sourceRevisions?.map(sourceRev => h(VersionSource, { key: rule.rev + '/' + sourceRev,
            ctl, rule, sourceRev, single: sourceRevisions.length === 1, usageToggle: toggle }))))
    }
    function RowMenu({ disabled, actions, trigger }) {
      const id = React.useId()
      const menu = React.useRef(null)
      const openAtEnd = React.useRef(false)
      const [open, setOpen] = useState(false)
      const items = () => Array.from(menu.current.querySelectorAll('[role=menuitem]:enabled'))
      useEffect(() => {
        const list = menu.current
        function opening(event) {
          if (event.newState !== 'open') return
          // The browser focuses this item while opening, before the deferred toggle event.
          list.querySelector('[autofocus]')?.removeAttribute('autofocus')
          items().at(openAtEnd.current ? -1 : 0)?.setAttribute('autofocus', '')
          openAtEnd.current = false
        }
        function toggled() {
          const showing = list.matches(':popover-open')
          setOpen(showing)
          if (!showing) return
          const rect = trigger.current.getBoundingClientRect()
          const below = innerHeight - rect.bottom - 8
          if (CSS.supports('position-area:block-end span-inline-start')) {
            list.style.positionTryOrder = below >= list.scrollHeight + 2 ? 'normal' : 'most-block-size'
          } else {
            list.style.maxHeight = ''
            const above = rect.top - 8
            const openAbove = below < list.offsetHeight && above > below
            list.style.maxHeight = Math.max(1, Math.min(list.offsetHeight, openAbove ? above : below)) + 'px'
            list.style.left = Math.max(4, Math.min(innerWidth - list.offsetWidth - 4, rect.right - list.offsetWidth)) + 'px'
            list.style.top = (openAbove ? rect.top - list.offsetHeight - 4 : rect.bottom + 4) + 'px'
          }
        }
        list.addEventListener('beforetoggle', opening)
        list.addEventListener('toggle', toggled)
        return () => {
          list.removeEventListener('beforetoggle', opening)
          list.removeEventListener('toggle', toggled)
        }
      }, [])
      function close() {
        menu.current.hidePopover()
        trigger.current.focus({ preventScroll: true })
      }
      function navigate(event) {
        if (event.key === 'Tab' || event.key === 'Escape') {
          close()
          if (event.key === 'Tab') return
        } else {
          const options = items()
          const current = options.indexOf(document.activeElement)
          let next
          switch (event.key) {
            case 'ArrowDown': next = (current + 1) % options.length; break
            case 'ArrowUp': next = (current - 1 + options.length) % options.length; break
            case 'Home': next = 0; break
            case 'End': next = options.length - 1; break
            default: return
          }
          options[next]?.focus()
        }
        event.preventDefault()
        event.stopPropagation()
      }
      return h(React.Fragment, null,
        h('button', { type: 'button', ref: trigger, className: 'dpm-tool dpm-row-menu-trigger', disabled,
          popoverTarget: id, title: t('more'), 'aria-label': t('more'), 'aria-haspopup': 'menu', 'aria-controls': id,
          'aria-expanded': open, onKeyDown: event => {
            if (event.key === 'Escape' && menu.current.matches(':popover-open')) return navigate(event)
            if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
            event.preventDefault()
            openAtEnd.current = event.key === 'ArrowUp'
            if (!menu.current.matches(':popover-open')) trigger.current.click()
          } }, memoryIcon('more')),
        h('div', { id, ref: menu, role: 'menu', 'aria-label': t('more'), popover: 'auto', className: 'dpm-row-menu',
          onKeyDown: navigate }, actions.map(({ label, run, danger }, index) =>
          h(React.Fragment, { key: label },
            danger && index > 0 && !actions[index - 1].danger && h('hr', { role: 'separator' }),
            h('button', { type: 'button', role: 'menuitem', tabIndex: -1, 'data-destructive': danger || undefined, onClick: () => { close(); run() } }, label)))))
    }
    function ScopeLabel({ scope, projectName }) {
      const label = scope === 'profile' ? t('scope.rowGlobal')
        : projectName ? t('scope.rowProject', { name: projectName }) : t('scope.project')
      return h('span', { className: 'dpm-scope-label', 'data-memory-scope': scope, title: label }, label)
    }
    function ManageRow({ rule, scope, projectName, destination, ctl, readOnly, perform, reload, announce, query, memoryEnabled, renewal, withheld = false }) {
      const [expanded, setExpanded] = useState(false)
      const [panel, setPanel] = useState(null)
      const [draft, setDraft] = useState('')
      const [conditions, setConditions] = useState({ when: '', exceptions: '' })
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      const [loaded, setLoaded] = useState(null)
      const sourceRequest = React.useRef(null)
      const disclosure = React.useRef(null)
      const menuTrigger = React.useRef(null)
      const restoreMenuFocus = React.useRef(false)
      const openedForAction = React.useRef(false)
      const detailsId = React.useId()
      const source = expanded && loaded?.rule === rule && loaded.renewal === renewal ? loaded : null
      const stale = panel != null && panel.rev !== rule.rev
      const editing = panel?.op === 'revise'
      const edited = draft.trim()
      const conditionChanged = conditions.when !== (rule.when || '') || conditions.exceptions !== (rule.exceptions || '')
      const canSaveEdit = editing && edited.length > 0 && edited.length <= 4096 &&
        (edited !== panel.original.trim() || conditionChanged)
      const conditionHint = editing && !rule.knowledge && [conditions.when, conditions.exceptions]
        .some(value => value.trim() && !edited.includes(value.trim()))
      useEffect(() => {
        // Withheld entries expose only the summary supplied by list/search for this scope.
        if (!expanded || withheld) return
        const abort = new AbortController()
        sourceRequest.current = abort
        ctl.call('manage', { op: 'source', args: { id: rule.id, rev: rule.rev } }, abort.signal)
          .then(({ result }) => {
            if (result?.status) throw Error(result.status)
            if (!abort.signal.aborted) setLoaded({ rule, renewal, result })
          })
          .catch(e => { if (!abort.signal.aborted) setLoaded({ rule, renewal, error: uiError(e) }) })
        return () => abort.abort()
      }, [ctl, rule, expanded, withheld, renewal])
      React.useLayoutEffect(() => {
        if (panel || !restoreMenuFocus.current) return
        const target = menuTrigger.current ?? disclosure.current
        target?.focus({ preventScroll: true })
        restoreMenuFocus.current = false
      }, [panel])
      function collapseRow() {
        sourceRequest.current?.abort()
        setLoaded(null)
        setExpanded(false)
      }
      function toggle() {
        if (busy) return
        setError('')
        if (expanded) {
          collapseRow()
          setPanel(null)
        } else setExpanded(true)
      }
      function updateSource(result, linkHadFocus) {
        if (result?.evidence !== 'verified_user_quote' && linkHadFocus) disclosure.current?.focus({ preventScroll: true })
        setLoaded(result?.id === rule.id && result.rev === rule.rev ? { rule, renewal, result } :
          { rule, renewal, error: uiError(Error(result?.status || 'not_found')) })
      }
      function select(op) {
        if (op === 'revise') {
          setDraft(title)
          setConditions({ when: rule.when || '', exceptions: rule.exceptions || '' })
        }
        openedForAction.current = !expanded
        setExpanded(true)
        setError('')
        setPanel({ op, rev: rule.rev, ...(op === 'revise' && { original: title }) })
      }
      function cancel() {
        restoreMenuFocus.current = true
        if (openedForAction.current) collapseRow()
        setPanel(null)
        setError('')
      }
      async function action(op) {
        if (busy || readOnly || stale || (withheld && op !== 'forget')) return
        if (op === 'revise' && !canSaveEdit) return
        const button = disclosure.current
        const row = button.closest('li')
        const nextFocus = (op === 'forget' || op === 'limit-to-project') ? row.nextElementSibling?.querySelector('.dpm-row-toggle')
          || row.previousElementSibling?.querySelector('.dpm-row-toggle')
          || row.closest('.dpm-pane')?.querySelector('input[type=search]') : button
        setBusy(true)
        setError('')
        try {
          const answer = await perform(op, { id: rule.id, rev: panel?.rev ?? rule.rev,
            ...(op === 'limit-to-project' && { projectKey: destination?.key }),
            ...(op === 'revise' ? { action: edited, when: conditions.when, exceptions: conditions.exceptions } : {}),
            ...(op === 'usage' ? { usage: rule.usage === 'proactive' ? 'on_demand' : 'proactive' } : {}) })
          if (row.contains(document.activeElement) || document.activeElement === document.body)
            nextFocus?.focus({ preventScroll: true })
          if (panel && openedForAction.current) collapseRow()
          setPanel(null)
          announce(answer?.status === 'review_required' ? t('notice.projectOnlyReview')
            : answer?.status === 'pending' ? t('notice.pending') : t({
            revise: 'notice.revise', forget: 'notice.forget',
            usage: 'notice.usage', 'limit-to-project': 'notice.projectOnly',
          }[op]))
          reload()
        } catch (e) {
          setExpanded(true)
          setError(uiError(e))
        } finally {
          setBusy(false)
        }
      }
      const onDemand = rule.usage !== 'proactive'
      const kind = kindLabels[rule.kind] ? t(kindLabels[rule.kind]) : rule.kind
      const showFactTopic = scope === 'profile' && rule.kind === 'fact' && Boolean(rule.topic)
      const title = (withheld ? rule.action : memoryStatement(rule, t('language'))) ||
        t(rule.scope === 'profile' ? 'withheld.profile' : 'withheld.project', { kind: kind || t('memory') })
      const detail = { ...rule, ...source?.result }
      const usageLabel = onDemand ? (rule.kind === 'fact' ? '' : t('usage.onDemand')) : t('usage.proactive')
      const meta = withheld ? rule.reasonText || t('reason.unavailable') : [kind, usageLabel,
        rule.pinned && !onDemand ? t('pinned') : ''].filter(Boolean).join(' · ')
      const actions = [
        !withheld && { label: t('edit'), run: () => select('revise') },
        !withheld && rule.canChangeUsage && { label: onDemand ? t('switchProactive') : t('switchOnDemand'), run: () => action('usage') },
        !withheld && rule.canLimitToProject && destination && { label: t('scope.limitToProject'), run: () => select('limit-to-project') },
        { label: t('withdraw'), run: () => select('forget'), danger: true },
      ].filter(Boolean)
      return h('li', { className: 'dpm-row', [withheld ? 'data-invalid-memory' : 'data-memory-rule']: rule.id },
        h('div', { className: 'dpm-memory-head' },
          h('button', { ref: disclosure, type: 'button', className: 'dpm-row-toggle', onClick: toggle,
            'aria-label': title, 'aria-describedby': detailsId + '-meta',
            'aria-expanded': expanded, 'aria-controls': expanded ? detailsId : undefined, 'aria-disabled': busy || undefined },
            h('span', { className: 'dpm-row-copy' },
              h('span', { id: detailsId + '-title', className: 'dpm-text' }, highlight(title, query)),
              h('span', { id: detailsId + '-meta', className: 'dpm-meta dpm-scope-meta' },
                h(ScopeLabel, { scope, projectName }), meta && ' · ', meta))),
          !readOnly && h(RowMenu, { disabled: busy || Boolean(panel), actions, trigger: menuTrigger })),
        expanded && h('div', { id: detailsId, className: 'dpm-row-detail',
          onKeyDown: event => {
            if (!panel || event.key !== 'Escape') return
            event.preventDefault()
            event.stopPropagation()
            if (!busy) cancel()
          } },
          editing ? h('form', { className: 'dpm-editor', onSubmit: e => {
            e.preventDefault()
            void action('revise')
          } },
            label(t('content'), h('textarea', { value: draft, required: true, maxLength: 4096,
              'aria-describedby': showFactTopic ? detailsId + '-title' : undefined,
              autoFocus: true, readOnly: readOnly || busy, onChange: e => setDraft(e.target.value) })),
            !rule.knowledge && h(React.Fragment, null,
              label(t('detail.when'), h('input', { value: conditions.when, maxLength: 4096,
                readOnly: readOnly || busy, onChange: e => setConditions(current => ({ ...current, when: e.target.value })) })),
              label(t('review.exceptions'), h('input', { value: conditions.exceptions, maxLength: 4096,
                readOnly: readOnly || busy, onChange: e => setConditions(current => ({ ...current, exceptions: e.target.value })) })),
              conditionHint && h('p', { className: 'dpm-muted', role: 'status' }, t('editor.conditionHint'))),
            h('div', { className: 'dpm-actions' },
              h('button', { type: 'button', onClick: cancel, disabled: busy }, t('cancel')),
              h('button', { type: 'submit', className: 'dpm-primary',
                disabled: busy || stale || readOnly || !canSaveEdit }, t('saveEdit')))) :
            h(React.Fragment, null,
              panel?.op === 'limit-to-project' && destination && h('div', { className: 'dpm-row-confirm', role: 'group', 'aria-describedby': detailsId + '-scope' },
                h('p', { id: detailsId + '-scope' }, t('scope.limitToNamedProject', { name: destination.name })),
                h('div', { className: 'dpm-actions' },
                  h('button', { type: 'button', autoFocus: true, disabled: busy, onClick: cancel }, t('cancel')),
                  h('button', { type: 'button', className: 'dpm-primary', disabled: readOnly || busy || stale,
                    onClick: () => action('limit-to-project') }, t('scope.limitToProject')))),
              panel?.op === 'forget' && h('div', { className: 'dpm-row-confirm', role: 'group', 'aria-describedby': detailsId + '-confirm' },
                h('p', { id: detailsId + '-confirm' }, t(rule.scope === 'profile' ? 'withdraw.global' : 'withdraw.project')),
                h('div', { className: 'dpm-actions' },
                  h('button', { type: 'button', autoFocus: true, disabled: busy, onClick: cancel }, t('cancel')),
                  h('button', { type: 'button', className: 'dpm-danger', disabled: readOnly || busy || stale,
                    onClick: () => action('forget') }, t('withdraw.confirm')))),
              withheld ? h(React.Fragment, null,
                rule.quote && h(React.Fragment, null, h('strong', null, t('source.savedExcerpt')), h('blockquote', null, rule.quote)),
                rule.time != null && h('p', { className: 'dpm-muted' }, new Date(rule.time).toLocaleString(t('language')))) :
                h(RuleDetail, { data: detail, statement: title, ctl, onRead: updateSource, focusTarget: disclosure,
                  sourceError: source?.error, sourceLoading: !source }),
              h(UsageSummary, { rule, memoryEnabled, withheld, ctl,
                sourceRevisions: !withheld ? source?.result?.sourceRevisions : undefined })),
          (stale || error) && h('p', { role: 'alert' }, stale ? t('error.conflict') : error)))
    }
    function Section({ title, label = title, items, count = items.length, render }) {
      const [limit, setLimit] = useState(50)
      if (!items.length) return null
      return h('section', { className: title ? 'dpm-section' : undefined, 'aria-label': label },
        title && h('div', { className: 'dpm-section-head' }, h('h4', null, title), h('small', null, count)),
        h('ul', null, items.slice(0, limit).map(render)),
        items.length > limit && h('button', { type: 'button', onClick: () => setLimit(limit + 50) },
          t('records.showMore', { count: Math.min(50, items.length - limit) })))
    }
    // Search hits are marked in place, so a long rule stays readable in context.
    function highlight(text, query) {
      const value = String(text ?? '')
      const words = [...new Set(String(query || '').trim().split(/\s+/).filter(Boolean))]
        .sort((a, b) => b.length - a.length).slice(0, 8)
      if (!words.length) return value
      const pattern = words.map(word => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
      return value.split(new RegExp('(' + pattern + ')', 'gi')).map((part, index) => index % 2
        ? h('mark', { key: index, className: 'dpm-mark' }, part)
        : part)
    }
    const shortcutKey = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent)
      ? '⌘K' : 'Ctrl K'
    function SettingRow({ as = 'div', rowRef, title, description, descriptionId, note, saving, children, ...props }) {
      return h(as, { ...props, ref:rowRef, className: 'dpm-setting-row' },
        h('span', { className: 'dpm-setting-copy' },
          h('span', { className: 'dpm-setting-title' }, title,
            saving && h('small', { className: 'dpm-setting-saving' }, t('settings.saving'))),
          h('span', { className: 'dpm-setting-desc', id: descriptionId }, description),
          note && h('span', { className: 'dpm-setting-note', id: descriptionId + '-note' }, memoryIcon('clock'), note)),
        children)
    }
    function SettingSwitch({ title, description, note, checked, disabled, busy, saving, onChange }) {
      const descriptionId = React.useId()
      return h(SettingRow, { title, description, descriptionId, note, saving },
        h('span', { className: 'dpm-switch-control' },
          h('input', { className: 'dpm-switch', type: 'checkbox', role: 'switch', 'aria-label': title,
            'aria-describedby': note ? descriptionId + ' ' + descriptionId + '-note' : descriptionId,
            'aria-disabled': busy || undefined, checked, disabled, onChange: event => onChange(event.target.checked) }),
          h('span', { className: 'dpm-switch-track', 'aria-hidden': true })))
    }
    const consolidationOutcomes = {
      duplicate: 'consolidation.duplicate', distinct: 'consolidation.distinct',
      stale: 'consolidation.stale', failed: 'consolidation.failed',
    }
    function ProfilePreferences({ ctl, children }) {
      const settings = useSyncExternalStore(ctl.subscribe, ctl.getSnapshot)
      const state = settings.consolidation
      const [pending, setPending] = useState(null)
      const writing = React.useRef(false)
      const [error, setError] = useState(null)
      const semanticPending = Boolean(settings.ready && settings.semantic?.pending)
      // Indexing is a background task, so the settings long-poll has no event to wake it.
      // While work remains, refresh the passive status line until the queue drains.
      useEffect(() => {
        if (!semanticPending) return
        const timer = setInterval(() => { ctl.refreshOnce().catch(() => {}) }, 2000)
        return () => clearInterval(timer)
      }, [semanticPending, ctl])
      async function change(method, enabled) {
        const before = ctl.getSnapshot()
        if (writing.current || !before.ready || before.readOnly || (method === 'set-consolidation' && !before.memoryEnabled)) return
        writing.current = true
        setPending({ method, enabled })
        setError(null)
        try {
          const updated = await ctl.call(method, { enabled })
          // A newer observation can arrive while the write response is in flight.
          const current = ctl.getSnapshot()
          ctl.refreshIfObserved(current === before || current.version === updated.version ? updated : undefined)
        } catch (e) {
          setError({ method, cause: e })
          ctl.refreshIfObserved()
        } finally {
          writing.current = false
          setPending(null)
        }
      }
      const groupProps = { className:'dpm-preferences', role:'group', 'aria-label':t('settings.group'), 'aria-busy':Boolean(pending) }
      if (!settings.ready) return h('div', groupProps,
        h('p', { className:'dpm-setting-state dpm-muted', role:settings.error ? 'alert' : 'status' },
          settings.error || t('settings.loading')), children)
      const savingMemory = pending?.method === 'set-memory-enabled'
      const savingReview = pending?.method === 'set-consolidation'
      const memoryEnabled = savingMemory ? pending.enabled : settings.memoryEnabled
      const reviewEnabled = savingReview ? pending.enabled : state.enabled
      const last = state.lastRun
      const formatTime = at => new Date(at).toLocaleString(document.documentElement.lang, {
        year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
      })
      let note
      if (memoryEnabled && reviewEnabled) {
        if (last) note = t('consolidation.last', { date: formatTime(last.at), outcome: t(consolidationOutcomes[last.outcome]) })
        else if (state.lastScanAt) note = t('consolidation.scan', { date: formatTime(state.lastScanAt) })
        else note = t('consolidation.wait')
      }
      const description = memoryEnabled ? t('consolidation.description')
        : t(reviewEnabled ? 'consolidation.paused' : 'consolidation.enableFirst')
      const semantic = settings.semantic ?? { languages: [], pending: 0, total: 0 }
      const semanticLanguages = semantic.languages.length === 2 &&
        semantic.languages.includes('en') && semantic.languages.includes('zh')
        ? t('semantic.lang.both')
        : semantic.languages.map(code => t('semantic.lang.' + code)).join(' / ')
      const semanticValue = !semantic.languages.length ? t('semantic.offValue')
        : semantic.pending
          ? t('semantic.progressValue', { done: Math.max(0, semantic.total - semantic.pending), total: semantic.total })
          : t(semantic.total === 1 ? 'semantic.readyValueOne' : 'semantic.readyValue', { count: semantic.total })
      const semanticDescription = !semantic.languages.length ? t('semantic.off')
        : semantic.pending
          ? t('semantic.indexing', { languages: semanticLanguages })
          : t('semantic.ready', { languages: semanticLanguages })
      return h('div', groupProps,
        h(SettingSwitch, { title: t('settings.enable'), description: t(memoryEnabled ? 'settings.description' : 'settings.off'),
          checked: memoryEnabled, disabled: settings.readOnly, busy: Boolean(pending), saving: savingMemory,
          onChange: enabled => change('set-memory-enabled', enabled) }),
        h(SettingSwitch, { title: t('consolidation.title'), description, note, checked: reviewEnabled,
          disabled: settings.readOnly || !memoryEnabled, busy: Boolean(pending), saving: savingReview,
          onChange: enabled => change('set-consolidation', enabled) }),
        h(SettingRow, { title: t('semantic.title'), description: semanticDescription },
          h('span', {
            className: 'dpm-setting-value',
            'data-semantic-state': !semantic.languages.length ? 'off' : semantic.pending ? 'indexing' : 'ready',
          }, semanticValue)),
        children,
        settings.readOnly && h('p', { className: 'dpm-setting-feedback' }, t('settings.readOnly')),
        error && h('p', { className: 'dpm-setting-feedback', role: 'alert' }, t('settings.saveFailed', {
          setting: t(error.method === 'set-memory-enabled' ? 'settings.enable' : 'consolidation.title'), reason: uiError(error.cause),
        })))
    }
    function SuggestionRow({ pair, scope, projectName, decide, readOnly }) {
      const [keep, choose] = useState('')
      const [busy, setBusy] = useState(false)
      const name = React.useId()
      async function submit(keepId) {
        if (busy) return
        setBusy(true)
        try { await decide(pair, keepId) }
        finally { setBusy(false) }
      }
      return h('li', { className: 'dpm-pending' },
        h('p', { className: 'dpm-meta' }, h(ScopeLabel, { scope, projectName })),
        h('div', { className: 'dpm-comparison', role: 'radiogroup', 'aria-label': t('consolidation.select') },
          [pair.left, pair.right].map(rule => h('label', { key: rule.id },
            h('input', { type: 'radio', name, value: rule.id, checked: keep === rule.id, disabled: readOnly || busy,
              onChange: () => choose(rule.id) }),
            h('span', { className: 'dpm-row-copy' },
              h('strong', { className: 'dpm-text' }, [subjectLabel(rule.subject), rule.topic].filter(Boolean).join(' · ')),
              h('span', { className: 'dpm-text' }, rule.action),
              h('span', { className: 'dpm-meta' }, [rule.usage === 'proactive' ? t('usage.proactive') : t('usage.onDemand'),
                rule.when && t('consolidation.when', { text: rule.when }), rule.exceptions && t('consolidation.exception', { text: rule.exceptions }), ...rule.paths].filter(Boolean).join(' · ')))))),
        h('div', { style: actionStyle },
          h('button', { type: 'button', disabled: !keep || readOnly || busy, onClick: () => submit(keep) }, t('consolidation.keepOne')),
          h('button', { type: 'button', disabled: readOnly || busy, onClick: () => submit(null) }, t('consolidation.keepBoth'))))
    }
    function useManagerResults(targets, controllerFor, live, text) {
      const [reply, setReply] = useState()
      const [version, setVersion] = useState(0)
      const reload = React.useCallback(() => setVersion(v => v + 1), [])
      // Keep a row's source, review and mutations on the same authorized session as its list.
      const targetKey = JSON.stringify(targets)
      const owners = React.useMemo(() => JSON.parse(targetKey).map(target => {
        const { root, cwd, projectKey } = target.context
        const expectedContext = { root, cwd, projectKey }
        const session = controllerFor(target.sessionId)
        return { ...target, key: JSON.stringify([target.scope, target.sessionId, expectedContext]), ctl: {
          call: (method, payload, signal) => session.call(method, { ...payload, scope: target.scope, expectedContext }, signal),
          refresh() { session.refreshIfObserved(); reload() },
        } }
      }), [targetKey, controllerFor, reload])
      const locale = t('language')
      // Locale renews server-translated results in place. Rows from the same authorized
      // scope, filter and page keep their focus, disclosure and unsaved edit state.
      const key = JSON.stringify([targetKey, text])
      const [selection, setSelection] = useState({ key, page: 0 })
      const page = selection.key === key ? selection.page : 0
      const pageSize = 50
      const resultKey = JSON.stringify([key, page])
      const previousSizes = React.useRef({ key, values: new Map() })
      const refreshOnLease = React.useRef(null)
      useEffect(() => {
        const abort = new AbortController()
        const words = text.normalize('NFKC').toLocaleLowerCase().split(/\s+/u)
        if (previousSizes.current.key !== key) previousSizes.current = { key, values: new Map() }
        const sizes = previousSizes.current.values
        const received = new Map()
        let running = false
        function windowAt(base, total = Infinity) {
          const start = Math.max(0, Math.min(total, page * pageSize - base))
          const end = Math.max(0, Math.min(total, (page + 1) * pageSize - base))
          return { offset: start, limit: end - start }
        }
        async function load(owner, window) {
          const previous = received.get(owner.key)
          try {
            const lease = previous?.offset === window.offset && previous.limit === window.limit ? previous.lease : undefined
            const data = await owner.ctl.call('manage', { op: text && !owner.pendingOnly ? 'search' : 'list', details: true,
              args: { query: text, locale }, page: owner.pendingOnly ? { offset: 0, limit: 0 } : window, lease }, abort.signal)
            if (data.unchanged && previous) return previous
            const pending = data.proposals.filter(p => {
              if (p.state !== 'pending') return false
              const fields = [t('section.pending'), t('scope.project'), owner.projectName,
                ...p.items.flatMap(item => [item.action, item.when, item.user_quote])]
              const searchable = fields.join(' ').normalize('NFKC').toLocaleLowerCase()
              return words.every(word => searchable.includes(word))
            })
            const result = { ...owner, ...window, lease: data.lease, total: owner.pendingOnly ? 0 : data.total,
              rows: data.result.rules, invalid: data.result.needs_review, pending,
              suggestions: owner.pendingOnly ? [] : data.suggestions, reviewRules: data.reviewRules,
              readOnly: data.readOnly, memoryEnabled: data.memoryEnabled }
            received.set(owner.key, result)
            return result
          } catch (e) {
            received.delete(owner.key)
            return { ...owner, total: 0, error: uiError(e) }
          }
        }
        async function refresh() {
          if (running) return
          running = true
          try {
            let base = 0
            let complete = true
            // Projects after this page return counts and review queues only. Counts can change
            // between requests, so correct a later project's window before displaying its rows.
            for (let i = 0; i < owners.length && !abort.signal.aborted; i += 4) {
              let estimated = base
              const results = await Promise.all(owners.slice(i, i + 4).map(owner => {
                const size = sizes.get(owner.key)
                const window = windowAt(estimated, size)
                estimated += size ?? 0
                return load(owner, window)
              }))
              const batch = new Map()
              for (let j = 0; j < results.length && !abort.signal.aborted; j++) {
                const owner = owners[i + j]
                let entry = results[j]
                let window = windowAt(base, entry.total)
                if (window.limit && (window.offset < entry.offset || window.offset + window.limit > entry.offset + entry.limit)) {
                  entry = await load(owner, window)
                  window = windowAt(base, entry.total)
                }
                sizes.set(owner.key, entry.total)
                base += entry.total
                if (!entry.error) {
                  const begin = Math.max(0, window.offset - entry.offset)
                  const end = begin + window.limit
                  batch.set(owner.key, { ...entry, rows: entry.rows.slice(begin, end),
                    invalid: entry.invalid.slice(Math.max(0, begin - entry.rows.length), Math.max(0, end - entry.rows.length)) })
                } else {
                  complete = false
                  batch.set(owner.key, entry)
                }
              }
              if (!abort.signal.aborted) setReply(previous => {
                const entries = new Map(previous?.key === resultKey ? previous.entries : [])
                for (const [id, entry] of batch) entries.set(id, entry)
                return { key: resultKey, entries }
              })
            }
            if (complete && !abort.signal.aborted && page && page * pageSize >= base)
              setSelection({ key, page: Math.max(0, Math.ceil(base / pageSize) - 1) })
          } finally { running = false }
        }
        const timer = setTimeout(() => { refreshOnLease.current = refresh; void refresh() }, text ? 140 : 0)
        return () => { clearTimeout(timer); refreshOnLease.current = null; abort.abort() }
      }, [owners, key, resultKey, page, locale, text, version])
      useEffect(() => { void refreshOnLease.current?.() }, [live])
      const entries = reply?.key === resultKey ? reply.entries : new Map()
      const groups = owners.map(owner => entries.get(owner.key)).filter(Boolean)
      const pages = Math.ceil(groups.reduce((sum, group) => sum + group.total, 0) / pageSize)
      return { groups, page, pages, selectPage: page => setSelection({ key, page }),
        loading: entries.size < owners.length, reload }
    }
    function ManagerList({ scope, text, view, clearSearch, incomplete, retry, children }) {
      const { groups, loading } = view
      const [status, announce] = useState('')
      useEffect(() => { announce('') }, [text])
      useEffect(() => {
        if (!status) return
        const timer = setTimeout(() => announce(''), 4000)
        return () => clearTimeout(timer)
      }, [status])
      async function perform(owner, op, args) {
        const { result } = await owner.ctl.call('manage', { op, args })
        if (['conflict', 'not_found', 'unavailable', 'read_only'].includes(result?.status))
          throw Error(result.status)
        return result
      }
      async function decide(owner, pair, keepId) {
        const ref = ({ id, rev }) => ({ id, rev })
        const left = ref(pair.left), right = ref(pair.right)
        try {
          await owner.ctl.call('decide-consolidation', { root: owner.context.root, left, right,
            keep: keepId === null ? null : left.id === keepId ? left : right })
          announce(keepId === null ? t('consolidation.keptBoth') : t('consolidation.keptOne'))
        } catch (e) { announce(uiError(e)) }
        owner.ctl.refresh()
      }
      const errors = groups.filter(owner => owner.error)
      const available = groups.filter(owner => !owner.error)
      const items = field => available.flatMap(owner => owner[field].map(item => ({ owner, item })))
      const rows = items('rows'), invalid = items('invalid'), pending = items('pending'), suggestions = items('suggestions')
      function renderRule({ owner, item: rule }, withheld = false) {
        return h(ManageRow, { key: owner.key + rule.id, rule, withheld, scope: owner.scope, projectName: owner.projectName,
          ctl: owner.ctl, perform: (op, args) => perform(owner, op, args), reload: owner.ctl.refresh, destination: owner.destination,
          readOnly: owner.readOnly, memoryEnabled: owner.memoryEnabled, renewal: owner, announce, query: text })
      }
      const noResults = !incomplete && !loading && !errors.length && !rows.length && !invalid.length && !pending.length && !suggestions.length
      const name = scope === 'profile' ? 'global' : scope
      return h('div', { className: 'dpm-manage' },
        children,
        h('div', { className: 'dpm-list' },
          errors.map(owner => h('p', { key: owner.key, role: 'alert' },
            t('scope.loadFailed', { name: owner.projectName || t('scope.global'), reason: owner.error }), ' ',
            h('button', { type: 'button', onClick: retry }, t('reload')))),
          loading && h('div', { className: 'dpm-loading', role: 'status' },
            h('span', { className: 'dpm-spinner', 'aria-hidden': true }), t('loading')),
          h(Section, { title: t('section.pending'), items: pending, count: pending.reduce((n, row) => n + row.item.items.length, 0),
            render: ({ owner, item: proposal }) => h('li', { className: 'dpm-pending', key: owner.key + proposal.id },
              h(Card, { ctl: owner.ctl, proposal, rules: owner.reviewRules, memoryEnabled: owner.memoryEnabled,
                scope: owner.scope, projectName: owner.projectName, query: text, readOnly: owner.readOnly, announce })) }),
          h(Section, { label: t('scope.' + name), items: rows, render: entry => renderRule(entry) }),
          h(Section, { title: t('section.duplicates'), items: suggestions, render: ({ owner, item: pair }) => h(SuggestionRow, {
            key: owner.key + pair.left.id + '@' + pair.left.rev + '/' + pair.right.id + '@' + pair.right.rev,
            pair, scope: owner.scope, projectName: owner.projectName, readOnly: owner.readOnly, decide: (p, keep) => decide(owner, p, keep) }) }),
          ['section.inactive', 'section.inapplicable'].map(key => h(Section, { key, title: t(key),
            items: invalid.filter(({ item }) => item.statusKey === key), render: entry => renderRule(entry, true) })),
          !loading && !incomplete && !errors.length && view.pages > 1 && h('nav', { className: 'dpm-pages', 'aria-label': t('records.pages') },
            h('button', { type: 'button', disabled: view.page === 0, onClick: () => view.selectPage(view.page - 1) }, t('records.previous')),
            h('span', { role: 'status' }, t('records.page', { page: view.page + 1, pages: view.pages })),
            h('button', { type: 'button', disabled: view.page + 1 >= view.pages, onClick: () => view.selectPage(view.page + 1) }, t('records.next'))),
          noResults && h('div', { className: 'dpm-empty', role: 'status' },
            h('span', { className: 'dpm-empty-icon' }, memoryIcon(text ? 'search' : name)),
            h('strong', { className: 'dpm-empty-title' }, t(text ? 'empty.results' : 'empty.' + name)),
            (text || (name !== 'all' && available.some(owner => owner.memoryEnabled))) && h('p', { className: 'dpm-empty-copy' },
              t(text ? 'empty.searchHint' : 'empty.' + name + 'Hint')),
            text && h('button', { type: 'button', className: 'dpm-empty-action', onClick: clearSearch }, t('empty.clear')))),
        status && h('div', { className: 'dpm-toast', role: 'status', 'aria-live': 'polite' }, status))
    }
    function folderName(path) {
      return path?.split(/[/\\]/).filter(Boolean).pop() || path
    }
    function onPickerKeyDown(event) {
      // Escape should dismiss an open native picker before it reaches the settings dialog.
      if (event.key === 'Escape' && CSS.supports('selector(select:open)') && event.currentTarget.matches(':open'))
        event.stopPropagation()
    }
    // The host checks session visibility before returning a directory. Resolve only
    // while the settings page is mounted, in small batches, and abort on exit.
    function useDirectory(choices, controllerFor, retry) {
      const [directory, setDirectory] = useState()
      const key = JSON.stringify(choices.map(s => [s.id, s.cwd]).sort(([a], [b]) => a.localeCompare(b)))
      useEffect(() => {
        const abort = new AbortController()
        const sessions = JSON.parse(key)
        const contexts = new Map()
        let incomplete = false
        async function load() {
          for (let i = 0; i < sessions.length && !abort.signal.aborted; i += 6) {
            await Promise.all(sessions.slice(i, i + 6).map(async ([id]) => {
              try {
                const ctx = await controllerFor(id).call('context', { includePending: true }, abort.signal)
                contexts.set(id, ctx)
              } catch (error) {
                // Closed and inaccessible sessions are intentionally absent from the picker.
                if (error.code !== 'unavailable') incomplete = true
              }
            }))
          }
          if (!abort.signal.aborted) setDirectory({ key, retry, contexts, incomplete })
        }
        void load()
        return () => abort.abort()
      }, [key, controllerFor, retry])
      return directory?.key === key && directory.retry === retry ? directory : null
    }
    function ProjectSessions({ sessions, selected, onSelect }) {
      if (sessions.length < 2) return null
      return h(SettingRow, { as: 'label', title: t('scope.session'), description: t('scope.sessionDescription') },
        h('span', { className: 'dpm-picker' }, h('select', { value: selected, 'aria-label': t('scope.session'),
          onChange: e => onSelect(e.target.value) }, sessions.map(({ session, context }) => h('option', { key: session.id, value: session.id },
          session.displayTitle || session.title || session.id,
          context.root !== context.cwd ? ' · ' + context.cwd : '',
          context.readOnly ? ' · ' + t('scope.readOnly') : '')))))
    }
    function ScopeBrowser({ choices, controllerFor, reviewTarget }) {
      const [openedFrom] = useState(() => (choices.find(s => s.retainedBy?.mainView) || choices[0]).id)
      const [selected, setSelected] = useState(() => reviewTarget
        ? { scope: 'project', sessionId: reviewTarget.sessionId, root: reviewTarget.root, projectKey: reviewTarget.projectKey }
        : { scope: 'all' })
      const focusReview = React.useRef(reviewTarget?.id)
      const preferredSessions = React.useRef(new Map())
      const [retry, setRetry] = useState(0)
      const directory = useDirectory(choices, controllerFor, retry)
      const origin = choices.find(s => s.id === openedFrom) || choices[0]
      const reader = directory && !directory.contexts.has(origin.id) ? choices.find(s => directory.contexts.has(s.id)) || origin : origin
      const chosen = choices.find(s => s.id === selected.sessionId) || reader
      const ctl = controllerFor(chosen.id)
      const live = useSyncExternalStore(ctl.subscribe, ctl.getSnapshot)
      const context = live.context
      const { scope, root: selectedRoot } = selected
      const listKey = JSON.stringify([scope, selectedRoot, chosen.id, context?.root, context?.cwd, context?.projectKey])
      const [search, setSearch] = useState(null)
      const searchInput = React.useRef(null)
      const query = search?.key === listKey ? search.value : ''
      function clearSearch() {
        setSearch(null)
        searchInput.current?.focus()
      }
      const projects = new Map()
      const domains = new Map()
      for (const session of choices) {
        const ctx = session.id === chosen.id ? context : directory?.contexts.get(session.id)
        if (!ctx?.root) continue
        for (const [map, key] of [[projects, ctx.root], [domains, ctx.projectKey || ctx.root]]) {
          if (!map.has(key)) map.set(key, [])
          map.get(key).push({ session, context: ctx })
        }
      }
      const roots = [...projects.keys()].sort((a, b) => folderName(a).localeCompare(folderName(b)) || a.localeCompare(b))
      const names = directoryLabels(roots)
      const projectName = root => names.get(root) || folderName(root)
      function representative(group) {
        const ctx = group[0].context
        const id = preferredSessions.current.get(ctx.projectKey || ctx.root)
        return group.find(entry => entry.session.id === id) || group.find(entry => entry.session.id === origin.id) || group[0]
      }
      function chooseSession(root, sessionId) {
        const entry = projects.get(root)?.find(e => e.session.id === sessionId)
        if (!entry) return
        preferredSessions.current.set(entry.context.projectKey || root, sessionId)
        setSearch(null)
        setSelected({ scope: 'project', root, sessionId, projectKey: entry.context.projectKey })
      }
      const name = scope === 'profile' ? 'global' : scope
      const projectHeading = t('scope.project')
      const scopePicker = h('span', { className: 'dpm-picker' }, memoryIcon(name),
        h('select', { className: 'dpm-scope-select', 'aria-label': t('scope'), title: selectedRoot || t('scope.' + name),
          value: selectedRoot || (scope === 'all' ? 'all' : ''),
          onKeyDown: onPickerKeyDown,
          onChange: event => {
            const value = event.target.value
            if (projects.has(value)) chooseSession(value, representative(projects.get(value)).session.id)
            else { setSearch(null); setSelected({ scope: value === 'all' ? 'all' : 'profile' }) }
          } },
          h('button', { type: 'button', 'aria-hidden': true }, h('selectedcontent')),
          h('option', { value: 'all' }, t('scope.all')),
          h('hr', { 'aria-hidden': true }),
          h('option', { value: '' }, t('scope.global')),
          (roots.length > 0 || selectedRoot) && h('optgroup', { label: projectHeading, 'aria-label': projectHeading },
            h('legend', { 'aria-hidden': true }, projectHeading),
            selectedRoot && !projects.has(selectedRoot) && h('option', { value: selectedRoot, disabled: true }, selectedRoot),
            roots.map(root => h('option', { key: root, value: root, title: root }, projectName(root))))))

      const scopeChanged = scope === 'project' && (selectedRoot !== context?.root || selected.sessionId !== chosen.id
        || selected.projectKey !== context?.projectKey)
      const searchable = Boolean(live.ready && !live.error && context && !scopeChanged && (scope !== 'all' || directory))
      const targets = []
      function add(scope, sessionId, ctx, pendingOnly = false) {
        const { root, cwd, projectKey, readOnly } = ctx
        targets.push({ scope, sessionId, pendingOnly, projectName: scope === 'project' ? projectName(root) : null,
          ...(scope === 'profile' && projectKey && root && !readOnly && sessionId === openedFrom &&
            (chosen.retainedBy?.mainView || choices.length === 1) && { destination: { key: projectKey, name: projectName(root) } }),
          context: { root, cwd, projectKey, readOnly } })
      }
      if (searchable) {
        if (scope !== 'project') add('profile', chosen.id, context)
        if (scope === 'project') add('project', chosen.id, context)
        if (scope === 'all') {
          const byRoot = new Map([...domains.values()].map(group => {
            const entry = representative(group)
            return [entry.context.root, entry]
          }))
          const listed = new Set()
          for (const root of roots) {
            const entry = byRoot.get(root)
            if (entry) {
              add('project', entry.session.id, entry.context)
              listed.add(entry.session.id)
            }
          }
          // Saved entries are shared by a project. A pending decision belongs to its source session.
          for (const [sessionId, ctx] of directory.contexts) {
            if (ctx.hasPending && !listed.has(sessionId)) add('project', sessionId, ctx, true)
          }
        }
      }
      const text = query.trim()
      const view = useManagerResults(targets, controllerFor, live, text)
      useEffect(() => {
        if (!focusReview.current || !searchable || view.loading) return
        const card = document.querySelector('.dpm-settings [data-memory-card="' + CSS.escape(focusReview.current) + '"]')
        if (card) card.focus()
        focusReview.current = undefined
      }, [searchable, view.loading, view.groups])
      const incomplete = scope === 'all' && directory?.incomplete
      const countsReady = searchable && !incomplete && !view.loading && view.groups.every(group => !group.error)
      const savedCount = countsReady ? view.groups.reduce((n, g) => n + g.total, 0) : 0
      const resultCount = countsReady ? view.groups.reduce((n, g) => g.pending.reduce((total, proposal) => total + proposal.items.length, n), savedCount) : 0
      function retryLoad() {
        setRetry(v => v + 1)
        ctl.refresh()
        view.reload()
      }
      let content
      if (live.error) {
        content = h('p', { role: 'alert' }, live.error, ' ', h('button', { type: 'button', onClick: retryLoad }, t('reload')))
      } else if (!live.ready || (scope === 'all' && !directory)) {
        content = h('p', { className: 'dpm-muted', role: 'status' }, t('loading'))
      } else if (!context) {
        content = h('p', { role: 'status' }, t('scope.unavailable'))
      } else if (scopeChanged) {
        content = h('p', { role: 'status' }, t('scope.changed'))
      } else {
        content = h(ManagerList, { key: listKey, scope, text, view, clearSearch, incomplete, retry: retryLoad },
          incomplete && h('p', { role: 'alert' }, t('scope.incomplete'), ' ',
            h('button', { type: 'button', onClick: retryLoad }, t('reload'))),
          scope === 'project' && h(ProjectSessions, { sessions: projects.get(selectedRoot) || [], selected: chosen.id,
            onSelect: sessionId => chooseSession(selectedRoot, sessionId) }),
          scope !== 'all' && context.readOnly && h('p', { className: 'dpm-muted', role: 'status' }, t('scope.readOnlyNotice')))
      }
      return h('div', { className: 'dpm-records-card' },
        h('div', { className: 'dpm-records-toolbar', role: 'search', 'aria-label': t('records') },
          scopePicker,
          h('span', { className: 'dpm-records-count', 'data-memory-count': true, 'aria-live': 'polite', 'aria-atomic': true },
            countsReady && (text
              ? t(resultCount === 1 ? 'records.foundOne' : 'records.foundMany', { count: resultCount })
              : t('records.savedCount', { count: savedCount }))),
          h('div', { className: 'dpm-search-wrap' }, memoryIcon('search'),
            h('input', { className: 'dpm-search', type: 'search', ref: searchInput,
              'aria-label': t('search'), placeholder: t('search'), disabled: !searchable,
              value: query, maxLength: 2048, onChange: e => setSearch({ key: listKey, value: e.target.value }) }),
            !query && searchable && h('kbd', { className: 'dpm-kbd', 'aria-hidden': true }, shortcutKey),
            query && h('button', { className: 'dpm-clear-search', type: 'button', 'aria-label': t('search.clear'),
              onClick: clearSearch }, memoryIcon('close')))),
        content)
    }
    const personalProject = { sessionId: '', projectKey: 'profile:personal', root: '' }
    const backupTarget = ({ sessionId, projectKey, root }) => ({ sessionId, projectKey, root })
    const targetName = target => target.projectKey === personalProject.projectKey ? t('scope.global') : target.root
    const backupDate = at => new Date(at).toLocaleString(document.documentElement.lang)
    const backupButton = (key, onClick, disabled, primary = false) => h('button', {
      type: 'button', disabled, className: primary ? 'dpm-primary' : undefined, onClick,
    }, t('backup.' + key))

    // A closed or rebound panel must not display the previous project's async results.
    function useBackupTask() {
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const active = React.useRef(null)
      useEffect(() => () => { active.current?.abort(); active.current = null }, [])
      async function run(work, accept) {
        if (active.current) return
        const abort = new AbortController()
        active.current = abort
        setBusy(true)
        setError('')
        try {
          const data = await work(abort.signal)
          if (!abort.signal.aborted) accept(data)
        } catch (cause) {
          if (!abort.signal.aborted) setError(uiError(cause))
        } finally {
          if (active.current === abort) { active.current = null; setBusy(false) }
        }
      }
      return { busy, error, run, resetError: () => setError('') }
    }
    function BackupFeedback({ task }) {
      return task.error ? h('p', { role: 'alert' }, task.error) :
        task.busy ? h('p', { className: 'dpm-meta', role: 'status' }, t('backup.working')) : null
    }
    function ActionDialog({ title, children, onCancel, busy, returnFocus, className = 'mb-dialog' }) {
      const titleId = React.useId()
      const dialog = React.useRef(null)
      const fallback = React.useRef(null)
      const backdropPress = React.useRef(false)
      fallback.current = returnFocus
      React.useLayoutEffect(() => {
        const node = dialog.current
        const owner = node.ownerDocument
        const trigger = owner.activeElement
        node.showModal()
        node.querySelector('[data-autofocus=true]')?.focus()
        return () => {
          node.close()
          // Deletion removes the row and its trigger in this same React commit.
          queueMicrotask(() => {
            if (owner.activeElement !== owner.body && owner.activeElement?.isConnected) return
            const replacement = typeof fallback.current === 'function' ? fallback.current() : fallback.current?.current
            const next = trigger?.isConnected && !trigger.disabled && trigger !== owner.body ? trigger : replacement
            next?.focus()
          })
        }
      }, [])
      function outside(e) {
        if (e.target !== e.currentTarget) return false
        const rect = e.currentTarget.getBoundingClientRect()
        return e.clientX < rect.left || e.clientX >= rect.right || e.clientY < rect.top || e.clientY >= rect.bottom
      }
      function dialogKey(e) {
        if (e.key === 'Escape') e.stopPropagation()
        if (e.key !== 'Tab' || e.defaultPrevented) return
        const controls = [...dialog.current.querySelectorAll('button:enabled, select:enabled, input:enabled, [tabindex="0"]')]
          .filter(node => !node.closest('select button') && node.getClientRects().length)
        const first = controls[0]
        const last = controls[controls.length - 1]
        if (!first || (e.shiftKey ? e.target === first : e.target === last)) {
          e.preventDefault()
          const next = e.shiftKey ? last : first
          next?.focus()
        }
      }
      return h('dialog', {className, ref:dialog, 'aria-labelledby':titleId,
        onCancel:e => { e.preventDefault(); e.stopPropagation(); if (!busy) onCancel() },
        onKeyDown:dialogKey,
        onPointerDown:e => { backdropPress.current = outside(e) },
        onClick:e => { if (!busy && backdropPress.current && outside(e)) onCancel() }},
        h('h3', {id:titleId}, title), children)
    }
    function SnapshotSchedules({ settings, targets, initialTarget, visible, scheduleVersion, activePlanId, onViewHistory }) {
      const [catalog, setCatalog] = useState(null)
      const [refresh, setRefresh] = useState(0)
      const [dialog, setDialog] = useState(null)
      const [notice, setNotice] = useState(null)
      const task = useBackupTask()
      const addButton = React.useRef(null)
      const heading = React.useRef(null)
      useEffect(() => {
        if (!visible) return
        const abort = new AbortController()
        async function list() {
          const plans = new Map()
          const available = new Set()
          const errors = new Set()
          let timeZone
          // The parent remounts on a scope or permission change. A failed batch
          // must not allow creating plans in scopes whose status is unknown.
          for (let i = 0; i < targets.length && !abort.signal.aborted; i += 256) {
            const batch = targets.slice(i, i + 256)
            try {
              const result = await settings.call('backup-schedule-list', {
                targets:batch.map(backupTarget), ...(i === 0 ? {includeSaved:true} : {}),
              }, abort.signal)
              const unavailable = new Set(result.unavailable)
              if (unavailable.size) errors.add(t('backup.schedule.unavailable'))
              for (const target of batch) if (!unavailable.has(target.projectKey)) available.add(target.projectKey)
              for (const plan of result.schedules) {
                // The first batch can rediscover a saved scope using its original session.
                // A later batch can resolve the same project through a writable one.
                const earlier = plans.get(plan.projectKey)
                if (!earlier || !plan.target.readOnly) plans.set(plan.projectKey, plan)
              }
              timeZone = result.timeZone
            } catch (cause) {
              if (!abort.signal.aborted) errors.add(uiError(cause))
            }
          }
          if (!abort.signal.aborted) setCatalog({plans, available, errors:[...errors], timeZone})
        }
        void list()
        return () => abort.abort()
      }, [settings, visible, scheduleVersion, refresh])
      const active = [...(catalog?.plans.values() || [])].sort((a,b) => a.nextAt - b.nextAt)
      const names = directoryLabels([...new Set([...targets.map(p => p.root), ...active.map(p => p.target.root)])])
      const scopeName = target => names.get(target.root) || targetName(target)
      const candidates = targets.filter(target => !target.readOnly && catalog?.available.has(target.projectKey) && !catalog.plans.has(target.projectKey))
      function open(mode, target) {
        task.resetError()
        setNotice(null)
        setDialog({mode, target, choices:mode === 'create' ? candidates : [target], plan:catalog.plans.get(target.projectKey)})
      }
      function change(target, frequency, expression) {
        const previous = dialog.plan
        const expected = {frequency:previous?.frequency || 'off'}
        if (previous?.frequency === 'cron') expected.expression = previous.expression
        task.run(async signal => {
          try {
            return await settings.call('backup-schedule-set', {target:backupTarget(target), expected, frequency,
              ...(frequency === 'cron' ? {expression} : {})}, signal)
          } catch (cause) {
            if (signal.aborted || cause.code !== 'schedule_changed') throw cause
            setDialog(null)
            setNotice({error:true, text:uiError(cause)})
            setRefresh(n => n + 1)
            return null
          }
        }, result => {
          if (!result) return
          setCatalog(current => {
            const plans = new Map(current.plans)
            if (frequency === 'off') plans.delete(target.projectKey)
            else plans.set(target.projectKey, {...result, planId:previous?.planId, projectKey:target.projectKey, target})
            return {...current, plans}
          })
          setDialog(null)
          setNotice({text:t(frequency === 'off' ? 'backup.schedule.deleted' : 'backup.schedule.saved')})
          setRefresh(n => n + 1)
        })
      }
      const returnFocus = () => addButton.current?.disabled ? heading.current : addButton.current
      return h('section', {className:'mb-section mb-plans', 'aria-label':t('backup.schedule.title')},
        h('div', {className:'mb-plans-head'},
          h('h4', {className:'mb-title', tabIndex:-1, ref:heading}, t('backup.schedule.title')),
          h('button', {type:'button', ref:addButton, className:'mb-button', disabled:!candidates.length,
            onClick:() => open('create', candidates.find(p => p.projectKey === initialTarget?.projectKey) || candidates[0])},
          backupIcon('calendar', 15), t('backup.schedule.create'))),
        !catalog && h('p', {className:'mb-hint', role:'status'}, t('loading')),
        catalog?.errors.length > 0 && h('p', {role:'alert'}, catalog.errors.join(' '), ' ',
          backupButton('refresh', () => setRefresh(n => n + 1))),
        catalog && !active.length && !catalog.errors.length && h('p', {className:'mb-hint'}, t('backup.schedule.empty')),
        active.length > 0 && h('ul', {className:'mb-plan-list'}, active.map(plan => {
          const target = plan.target
          const key = target.projectKey
          const date = new Date(plan.nextAt)
          return h('li', {key, 'data-plan-scope':key},
            h('div', {className:'mb-plan-info'},
              h('div', {className:'mb-plan-summary'}, backupIcon(target.root ? 'folder' : 'user', 15),
                h('strong', {className:'mb-plan-name', title:target.root || undefined}, scopeName(target)),
                plan.frequency === 'cron' ? h('code', {dir:'ltr', title:plan.expression}, plan.expression) :
                  h('span', {className:'mb-caption'}, t('backup.schedule.' + plan.frequency)),
                target.readOnly && h('span', {className:'mb-caption'}, t('scope.readOnly'))),
              h('div', {className:'mb-hint mb-plan-next'}, t('backup.schedule.next'), ' ',
                h('time', {dateTime:date.toISOString()}, scheduleDate(date, catalog.timeZone)), ' · ', catalog.timeZone)),
            h('div', {className:'mb-plan-actions'},
              h('button', {type:'button', className:'mb-button', disabled:!plan.planId,
                'aria-current':activePlanId && activePlanId === plan.planId ? 'true' : undefined,
                onClick:event => onViewHistory(plan, scopeName(target), event.currentTarget)}, t('backup.schedule.history')),
              ['edit','remove'].map(mode =>
                h('button', {key:mode, type:'button', className:'mb-button', disabled:target.readOnly,
                  onClick:() => open(mode, target)}, t('backup.schedule.' + mode)))))
        })),
        notice && h('p', {className:'mb-hint', role:notice.error ? 'alert' : 'status'}, notice.text),
        dialog?.mode === 'remove' ? h(ActionDialog, {title:t('backup.schedule.deleteTitle'), busy:task.busy,
          onCancel:() => setDialog(null), returnFocus},
          h('p', null, t('backup.schedule.deleteHint', {name:scopeName(dialog.target)})),
          h(BackupFeedback, {task}),
          h('div', {className:'mb-dialog-actions'},
            h('button', {type:'button', className:'mb-button', 'data-autofocus':true, disabled:task.busy,
              onClick:() => setDialog(null)}, t('backup.cancel')),
            h('button', {type:'button', className:'mb-button mb-primary', disabled:task.busy,
              onClick:() => change(dialog.target, 'off')}, t('backup.schedule.remove')))) :
          dialog && h(SnapshotScheduleDialog, {settings, targets:dialog.choices, initialTarget:dialog.target,
            plan:dialog.plan, timeZone:catalog.timeZone, task, change, close:() => setDialog(null), returnFocus}))
    }
    function scheduleDate(date, timeZone) {
      // A remote host can have a newer timezone database than the browser.
      try {
        return date.toLocaleString(document.documentElement.lang, {timeZone, dateStyle:'medium', timeStyle:'short'})
      } catch (cause) {
        if (!(cause instanceof RangeError)) throw cause
        return date.toISOString()
      }
    }
    function SnapshotScheduleDialog({ settings, targets, initialTarget, plan, timeZone:hostZone, task, change, close, returnFocus }) {
      const cronId = React.useId()
      const [scope, setScope] = useState(initialTarget.projectKey)
      const [frequency, setFrequency] = useState(plan?.frequency || 'daily')
      const [expression, setExpression] = useState(plan?.expression || '')
      const [preview, setPreview] = useState(null)
      const [previewRetry, setPreviewRetry] = useState(0)
      const target = targets.find(p => p.projectKey === scope)
      const names = directoryLabels(targets.map(p => p.root))
      const custom = frequency === 'cron'
      const cron = custom ? expression : ''
      const comparable = text => text.trim().replace(/\s+/g, ' ').toUpperCase()
      const changed = frequency !== plan?.frequency || (custom && comparable(cron) !== comparable(plan.expression))
      const previewKey = JSON.stringify([scope, frequency, cron])
      const needsPreview = changed && (!custom || !!cron.trim())
      const currentPreview = changed ? (preview?.key === previewKey ? preview : null) : plan
      const canSave = changed && !task.busy && !!currentPreview?.nextAt
      useEffect(() => {
        if (!needsPreview) return
        const abort = new AbortController()
        const timer = setTimeout(async () => {
          try {
            const result = await settings.call('backup-schedule-preview', {
              target:backupTarget(target), frequency, ...(custom ? {expression:cron} : {}),
            }, abort.signal)
            if (!abort.signal.aborted) setPreview({...result, key:previewKey})
          } catch (cause) {
            if (!abort.signal.aborted) setPreview({key:previewKey, error:uiError(cause), invalid:cause.code === 'invalid_cron'})
          }
        }, custom ? 240 : 0)
        return () => { clearTimeout(timer); abort.abort() }
      }, [settings, needsPreview, previewKey, previewRetry])
      function resetPreview() {
        setPreview(null)
        task.resetError()
      }
      function picker(label, value, options, onChange, disabled) {
        return h('label', {className:'mb-field'}, t(label), h('span', {className:'dpm-picker'},
          h('select', {value, 'aria-label':t(label), onChange:e => onChange(e.target.value), disabled, onKeyDown:onPickerKeyDown},
            h('button', {type:'button', 'aria-hidden':true}, h('selectedcontent')), options)))
      }
      function save(e) {
        e.preventDefault()
        if (canSave) change(target, frequency, cron)
      }
      const timeZone = currentPreview?.timeZone || hostZone
      const nextTime = currentPreview?.nextAt ? new Date(currentPreview.nextAt) : null
      return h(ActionDialog, {title:t(plan ? 'backup.schedule.editTitle' : 'backup.schedule.create'), onCancel:close, busy:task.busy, returnFocus}, h('form', {onSubmit:save},
        h('div', {className:'mb-schedule-fields'},
          picker('backup.schedule.scope', scope, targets.map(p =>
            h('option', {key:p.projectKey, value:p.projectKey, title:targetName(p)}, names.get(p.root) || targetName(p))),
          key => { setScope(key); resetPreview() }, task.busy || !!plan),
          picker('backup.schedule.frequency', frequency, ['hourly','daily','weekly','cron'].map(f =>
            h('option', {key:f, value:f}, t('backup.schedule.' + f))), f => { setFrequency(f); resetPreview() }, task.busy),
          custom && h('div', {className:'mb-schedule-cron'},
            h('label', {className:'mb-field'}, t('backup.schedule.expression'), h('input', {type:'text', value:expression,
              dir:'ltr', spellCheck:false, autoCapitalize:'off', autoComplete:'off', placeholder:'* * * * *',
              disabled:target.readOnly || task.busy, 'aria-invalid':currentPreview?.invalid || undefined,
              'aria-describedby':cronId + 'hint' + (currentPreview?.invalid ? ' ' + cronId + 'error' : ''),
              onChange:e => { setExpression(e.target.value); resetPreview() }})),
            h('div', {className:'mb-hint', id:cronId+'hint'}, t('backup.schedule.fields'),
              h('div', null, h('code', {dir:'ltr'}, '0 9 * * 1-5'), ' · ', t('backup.schedule.example')))),
          h('div', {className:'mb-schedule-preview'},
            h('div', {className:'mb-hint'}, t('backup.schedule.next'), ' · ', t('backup.schedule.zone', {zone:timeZone})),
            nextTime ? h('time', {role:'status', dateTime:nextTime.toISOString()}, scheduleDate(nextTime, timeZone)) :
              currentPreview?.error ? h('p', {id:cronId+'error', role:'alert'}, currentPreview.error,
                !currentPreview.invalid && backupButton('refresh', () => { setPreview(null); setPreviewRetry(n => n + 1) })) :
                h('p', {className:'mb-hint', role:'status'}, t(custom && !cron.trim() ? 'backup.schedule.enter' : 'loading'))),
          h('p', {className:'mb-hint'}, t('backup.schedule.hint')),
          h(BackupFeedback, {task})),
        h('div', {className:'mb-dialog-actions'},
          h('button', {type:'button', className:'mb-button', onClick:close, disabled:task.busy}, t('backup.cancel')),
          h('button', {type:'submit', className:'mb-button mb-primary', disabled:!canSave}, t('backup.schedule.save')))))
    }
    const backupLocalCss = `
      .mb-local,.mb-export {display:grid;gap:16px;min-width:0}
      .mb-history-title,.mb-project-head,.mb-password-head {display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
      .mb-selected-count {color:var(--mb-muted);font-size:12px;font-variant-numeric:tabular-nums}
      .dpm-backup .mb-project-head button,.dpm-backup .mb-password-head button {background:transparent;color:var(--mb-muted);padding-inline:5px;font-size:12px}
      .dpm-backup .mb-project-head button:hover,.dpm-backup .mb-password-head button:hover {background:var(--dpm-soft);color:var(--dpm-ink)}
      .mb-local,.dpm-backup .mb-history {grid-template-columns:minmax(0,1fr)}
      .dpm-backup .mb-history {gap:0}
      .mb-history-title {padding:0 0 12px;border-bottom:var(--dpm-divider)}
      .mb-history-title>div {display:flex;align-items:center;flex-wrap:wrap;gap:4px;min-width:0;max-width:100%}
      .mb-history-title .mb-history-heading {flex-wrap:nowrap}
      .mb-history-title .mb-title {flex:none;margin-inline-end:6px;white-space:nowrap}
      .mb-history-heading .dpm-picker {flex:0 1 auto;max-width:min(12rem,100%)}
      .mb-history-heading .dpm-picker select {height:30px;padding-inline-start:9px;background:var(--dpm-soft);border-color:transparent;box-shadow:none}
      .mb-history-title .mb-history-actions {margin-inline-start:auto;gap:8px}
      .dpm-backup .mb-iconaction,.dpm-backup .mb-history-restore {min-height:30px;background:transparent;border-color:transparent;color:var(--mb-muted)}
      .dpm-backup .mb-iconaction {min-width:30px;padding:5px}
      .dpm-backup .mb-history-restore {padding-inline:8px}
      .dpm-backup :is(.mb-iconaction,.mb-history-restore):enabled:hover {background:var(--dpm-soft);color:var(--dpm-ink)}
      .dpm-backup .mb-history-item {display:flex;align-items:center;gap:4px 10px;padding:12px 0;border-bottom:var(--dpm-divider)}
      .mb-history .dpm-backup-list {min-width:0}
      .mb-history-item .mb-history-details {min-width:0;flex:1}
      .dpm-backup .mb-history-details>summary {display:flex;align-items:center;gap:7px;max-width:100%;width:fit-content;border-radius:4px;text-align:start;cursor:pointer;list-style:none}
      .mb-history-details>summary::-webkit-details-marker {display:none}
      .mb-history-details>summary>svg {color:var(--mb-muted)}
      .mb-history-details[open]>summary>svg {transform:rotate(90deg)}
      .mb-history-copy {min-width:0}
      .mb-history-details time,.mb-project-copy strong {display:block;font-size:13px;font-weight:550}
      .mb-history-details time {font-variant-numeric:tabular-nums}
      .mb-history-stamp {display:flex;align-items:center;flex-wrap:wrap;gap:3px 8px}
      .mb-history-origin {padding:0 5px;border:var(--dpm-divider);border-radius:4px;color:var(--mb-muted);font-size:11px;line-height:17px;white-space:nowrap}
      .mb-history-plan {font-size:12px;color:var(--mb-muted);overflow-wrap:anywhere}
      .mb-history-title .mb-title:has(.mb-history-plan) {flex:0 1 auto;white-space:normal}
      .mb-history-heading h4:focus-visible {outline:1.5px solid var(--mb-focus);outline-offset:2px;border-radius:3px}
      .mb-history-notice {position:sticky;top:4px;z-index:1;align-self:start}
      .mb-history-notice[data-active] {display:flex;align-items:center;gap:8px;margin-block:8px;padding:4px 6px 4px 10px;
        background:var(--dpm-surface);border:var(--dpm-divider);border-radius:var(--dpm-radius-sm);font-size:13px;color:var(--dpm-ink)}
      .mb-history-notice>svg {flex:none}
      .mb-history-notice button {margin-inline-start:auto}
      .mb-history-meta {display:flex;align-items:baseline;flex-wrap:wrap;gap:0 6px;font-size:12px;line-height:1.5;color:var(--mb-muted)}
      .mb-history-size {white-space:nowrap;font-variant-numeric:tabular-nums}
      .mb-history-size::before {content:"·";margin-inline:0 6px}
      .mb-history-scope {display:inline-flex;align-items:center;gap:5px;min-width:0;max-width:100%}
      .mb-history-scope>span {overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .mb-history-item>.mb-toolbar {gap:1px;flex-wrap:nowrap}
      .mb-history-more {display:grid;gap:3px;padding:5px 0 0 20px;color:var(--mb-muted);font-size:11px;line-height:1.4;overflow-wrap:anywhere}
      .mb-history-id code {font-size:inherit}
      .mb-snapshot-empty {display:flex;align-items:center;justify-content:center;gap:8px;padding:30px 8px;color:var(--mb-muted);font-size:13px}
      .mb-history-progress,.mb-history-errors,.mb-history-pages {padding:12px 0}
      .mb-history-pages {text-align:center}
      .mb-snapshot-facts {display:grid;gap:4px;margin-top:12px;padding:10px 12px;border:var(--dpm-divider);border-radius:var(--dpm-radius-sm);font-size:13px}
      .mb-snapshot-facts .mb-history-scope {font-weight:500}
      .mb-snapshot-facts .mb-history-scope>span {white-space:normal;overflow-wrap:anywhere}
      .mb-snapshot-facts .mb-hint,.mb-dialog-path {overflow-wrap:anywhere}
      .mb-snapshot-scope {min-width:0}
      .mb-snapshot-scope>.dpm-picker {width:100%;max-width:100%}
      .mb-snapshot-scope select {width:100%}
      @container (max-width:440px) {
        .mb-history-title {align-items:start;gap:8px}
        .mb-history-title .mb-history-actions {margin-inline-start:0}
        .mb-history-item>.mb-toolbar {align-self:start}
      }
      .mb-export .mb-section {gap:8px}
      .mb-export .mb-project-head button,.mb-export .mb-password-head button {border-color:transparent}
      .mb-project-list {border-block:var(--dpm-divider)}
      .dpm-backup .mb-project-option {display:flex;align-items:center;gap:9px;padding:9px 8px 9px 4px;min-height:48px;cursor:pointer}
      .mb-project-option+.mb-project-option {border-top:var(--dpm-divider)}
      @media (hover:hover){.mb-project-option:hover:has(input:enabled) {background:var(--dpm-soft)}}
      .mb-project-option[data-checked=true] .mb-iconbox {color:var(--dpm-ink)}
      .mb-project-option:has(input:disabled) {cursor:default}
      .mb-project-option[data-disabled=true] {opacity:.65}
      .mb-project-copy {flex:1;min-width:0;overflow-wrap:anywhere}
      .mb-project-copy .mb-hint {display:block;line-height:1.4}
      .mb-export input[type=checkbox] {accent-color:var(--dpm-primary);flex:none;width:15px;height:15px;margin:0}
      .mb-password-grid {display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,12rem),1fr));gap:10px}
      .mb-password-grid label {display:grid;gap:5px;font-size:12px;color:var(--mb-muted)}
      .dpm-backup .mb-password-grid input {width:100%;max-width:none}
      .mb-export-success {display:grid;gap:2px}
      @container (max-width:400px) {.mb-password-grid {grid-template-columns:1fr}}
    `
    function LocalSnapshots({ settings, targets, currentTarget, visible, snapshotVersion, scheduleVersion }) {
      const [filter, setFilter] = useState('')
      const [plan, setPlan] = useState(null)
      const heading = React.useRef(null)
      const historyButton = React.useRef(null)
      const initialTarget = targets.find(target => target.projectKey === filter) || currentTarget
      function viewHistory(schedule, name, button) {
        historyButton.current = button
        setPlan({id:schedule.planId, target:schedule.target, name})
      }
      React.useLayoutEffect(() => {
        if (plan) {
          heading.current?.focus({preventScroll:true})
          heading.current?.scrollIntoView({block:'nearest'})
        } else if (historyButton.current) {
          const nextFocus = historyButton.current.isConnected ? historyButton.current : heading.current
          historyButton.current = null
          nextFocus?.focus()
        }
      }, [plan])
      return h('div', {className:'mb-local'},
        h('style', null, backupLocalCss),
        h(SnapshotSchedules, {settings, targets, initialTarget, visible, scheduleVersion, activePlanId:plan?.id, onViewHistory:viewHistory}),
        h(SnapshotHistory, {key:plan?.id || 'all', settings, targets:plan ? [plan.target] : targets, currentTarget, visible,
          snapshotVersion, filter:plan ? plan.target.projectKey : filter, setFilter, heading, plan,
          showAll:() => { setFilter(''); setPlan(null) }}))
    }
    function SnapshotHistory({settings, targets, currentTarget, visible, snapshotVersion, filter, setFilter, heading, plan, showAll}) {
      const task = useBackupTask()
      const [history, setHistory] = useState([])
      const [refresh, setRefresh] = useState(0)
      const [loadedRefresh, setLoadedRefresh] = useState(-1)
      const loading = loadedRefresh !== refresh
      const pageSize = 20
      const [limit, setLimit] = useState(pageSize)
      const [dialog, setDialog] = useState(null)
      const [message, setMessage] = useState('')
      const createButton = React.useRef(null)
      // The parent remounts this panel when the authorized catalog (including write access) changes.
      useEffect(() => {
        if (!visible || task.busy) return
        const abort = new AbortController()
        async function load() {
          const groups = []
          for (let start = 0; start < targets.length && !abort.signal.aborted; start += 4) {
            const batch = await Promise.all(targets.slice(start, start + 4).map(async target => {
              try {
                const result = await settings.call('backup-list', {target:backupTarget(target), planId:plan?.id}, abort.signal)
                return { target, snapshots: result.snapshots }
              } catch (cause) {
                return { target, snapshots: [], error: uiError(cause) }
              }
            }))
            groups.push(...batch)
          }
          if (!abort.signal.aborted) {
            setHistory(groups)
            setLoadedRefresh(refresh)
          }
        }
        // Coalesce notifications from one scheduler tick. Background refreshes keep
        // the current rows and their controls interactive. A mutation aborts a stale read.
        const timer = loading ? undefined : setTimeout(load, 120)
        if (loading) void load()
        return () => { clearTimeout(timer); abort.abort() }
      }, [settings, visible, refresh, snapshotVersion, task.busy])
      const names = directoryLabels(targets.map(target => target.root))
      const filtered = targets.find(target => target.projectKey === filter)
      const isGlobal = target => target.projectKey === personalProject.projectKey
      const shortName = target => plan?.name || names.get(target.root) || targetName(target)
      const scopeLabel = target => isGlobal(target) ? t('backup.history.global') : t('backup.history.project', { name: shortName(target) })
      function snapshotSize(bytes) {
        if (!Number.isSafeInteger(bytes) || bytes < 0) return null
        const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB']
        let unit = 0, value = bytes
        while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++ }
        const lang = document.documentElement.lang || undefined
        const exact = bytes.toLocaleString(lang)
        const formatted = value.toLocaleString(lang, {maximumFractionDigits:1}) + ' ' + units[unit]
        return h('span', {className:'mb-history-size', 'data-bytes':bytes, title:t('backup.history.contentSize', {bytes:exact})}, formatted)
      }
      const snapshotScope = target => h('span', { className: 'mb-history-scope', title: target.root || undefined },
        backupIcon(isGlobal(target) ? 'user' : 'folder', 13), h('span', null, scopeLabel(target)))
      const rows = React.useMemo(() => history
        .filter(group => !filter || group.target.projectKey === filter)
        .flatMap(group => group.snapshots.map(snapshot => ({ target: group.target, snapshot })))
        .sort((a, b) => b.snapshot.created - a.snapshot.created), [history, filter])
      const failures = history.filter(group => group.error && (!filter || group.target.projectKey === filter))
      const writable = targets.filter(target => !target.readOnly)
      const disabled = loading || task.busy
      function invoke(op, target, snapshot) {
        if (disabled || !target || target.readOnly) return
        setMessage('')
        task.run(signal => settings.call('backup-' + op, {target:backupTarget(target), planId:plan?.id, ...(snapshot ? {id:snapshot.id} : {})}, signal), result => {
          setHistory(groups => groups.map(group => group.target.projectKey === target.projectKey
            ? { target, snapshots: result.snapshots } : group))
          setDialog(null)
          setMessage(op === 'restore' ? t('backup.restored', result) : t(op === 'create' ? 'backup.created' : 'backup.deleted'))
        })
      }
      function ask(op, target, snapshot, trigger) {
        setMessage('')
        task.resetError()
        setDialog({ op, target, snapshot, trigger })
      }
      function chooseScope(value) {
        setFilter(value)
        setLimit(pageSize)
        setMessage('')
        task.resetError()
      }
      function scopePicker(value, onChange, all, busy = false) {
        const name = targets.find(target => target.projectKey === value)
        const options = all ? targets : writable
        return h('span', { className: 'dpm-picker' }, h('select', { value, disabled: busy,
          className: 'dpm-scope-select mb-scope-select', 'aria-label': t('backup.scope'),
          title: name ? targetName(name) : t('backup.history.all'), onKeyDown: onPickerKeyDown,
          onChange: event => onChange(event.target.value) },
          h('button', { type: 'button', 'aria-hidden': true }, h('selectedcontent')),
          all && h('option', { value: '' }, t('backup.history.all')),
          options.map(target => h('option', { key: target.projectKey, value: target.projectKey, title: targetName(target) }, shortName(target)))))
      }
      function showDialog() {
        if (!dialog || !visible) return null
        const { op, target, snapshot, trigger } = dialog
        return h(ActionDialog, { title: t('backup.' + op), onCancel: () => setDialog(null), busy: task.busy,
          returnFocus: () => trigger?.isConnected ? trigger : (createButton.current || heading.current) },
          op === 'create'
            ? h('label', { className: 'mb-field mb-snapshot-scope' }, t('backup.scope'),
              scopePicker(target.projectKey, key => setDialog({ ...dialog, target: writable.find(item => item.projectKey === key) }), false, task.busy),
              target.root && h('span', { className: 'mb-hint mb-dialog-path' }, target.root))
            : h(React.Fragment, null, h('p', null, t('backup.confirm.' + op)),
              h('div', { className: 'mb-snapshot-facts' }, snapshotScope(target),
                target.root && h('span', { className: 'mb-hint' }, target.root),
                h('span', { className: 'mb-hint' }, backupDate(snapshot.created), ' · ', t('backup.nEntries', { count: snapshot.entries }), ' ', snapshotSize(snapshot.contentBytes)))),
          h(BackupFeedback, { task }),
          h('div', { className: 'mb-dialog-actions' },
            h('button', { type: 'button', className: 'mb-button', 'data-autofocus': true, disabled: task.busy,
              onClick: () => setDialog(null) }, t('backup.cancel')),
            h('button', { type: 'button', className: 'mb-button mb-primary', disabled: disabled || target.readOnly,
              onClick: () => invoke(op, target, snapshot) }, t('backup.' + op))))
      }
      function row({ target, snapshot }) {
        const { id, created, entries } = snapshot
        const source = snapshot.source === 'manual' || snapshot.source === 'scheduled' ? snapshot.source : 'unknown'
        const disableActions = disabled || target.readOnly
        return h('li', { key: JSON.stringify([target.projectKey, id]), className: 'dpm-backup-row mb-history-item', 'data-scope': target.projectKey },
          h('details', { className: 'mb-history-details' },
            h('summary', null, backupIcon('chevron', 13),
              h('span', { className: 'mb-history-copy' },
                h('span', {className:'mb-history-stamp'}, h('time', {dateTime:new Date(created).toISOString()}, backupDate(created)),
                  h('span', {className:'mb-history-origin', 'data-source':source}, t('backup.history.' + source))),
                h('span', { className: 'mb-history-meta' }, snapshotScope(target), h('span', { 'aria-hidden': true }, '·'),
                  h('span', null, t('backup.nEntries', { count: entries })), snapshotSize(snapshot.contentBytes)))),
            h('div', { className: 'mb-history-more' }, target.root && h('span', null, target.root),
              h('span', { className: 'mb-history-id' }, h('code', null, id)))),
          h('div', { className: 'mb-toolbar' },
            h('button', { type: 'button', 'data-action': 'restore', className: 'mb-button mb-history-restore', disabled: disableActions,
              onClick: event => ask('restore', target, snapshot, event.currentTarget) }, t('backup.restore')),
            h('button', { type: 'button', 'data-action': 'delete', className: 'mb-button mb-iconaction', 'aria-label': t('backup.delete'),
              title: t('backup.delete'), disabled: disableActions, onClick: event => ask('delete', target, snapshot, event.currentTarget) }, backupIcon('trash', 15))))
      }
      return h(React.Fragment, null,
        h('section', { className: 'mb-section mb-history', 'aria-label': t('backup.local.history') },
          h('div', { className: 'mb-history-title' },
            h('div', { className: 'mb-history-heading' }, h('h4', {className:'mb-title', tabIndex:-1, ref:heading},
              t('backup.local.history'), plan && h('span', {className:'mb-history-plan'}, ' · ', t('backup.schedule.historyFor', {name:plan.name}))),
              !plan && scopePicker(filter, chooseScope, true, task.busy),
              h('button', { type: 'button', className: 'mb-button mb-iconaction', 'aria-label': t('backup.refresh'), title: t('backup.refresh'),
                disabled, onClick: () => { setMessage(''); task.resetError(); setRefresh(value => value + 1) } }, backupIcon('refresh', 14))),
            h('div', { className: 'mb-history-actions' },
              plan ? h('button', {type:'button', className:'mb-button', disabled:task.busy, onClick:showAll},
                backupIcon('back', 14), t('backup.history.showAll')) : h('button', { ref: createButton, type: 'button', className: 'mb-button mb-primary',
                disabled: disabled || (filtered ? filtered.readOnly : !writable.length), onClick: event => {
                  if (filtered) invoke('create', filtered)
                  else ask('create', writable.find(target => target.projectKey === currentTarget?.projectKey) || writable[0], null, event.currentTarget)
                } }, t('backup.create')))),
          h('div', {className:'mb-history-notice', 'data-active':message ? true : undefined},
            message && backupIcon('check', 16), h('span', {role:'status', 'aria-atomic':true}, message),
            message && h('button', {type:'button', className:'mb-button mb-iconaction', 'aria-label':t('close'), title:t('close'),
              onClick:() => { setMessage(''); heading.current?.focus() }}, backupIcon('close', 14))),
          loading && h('p', { className: 'mb-history-progress mb-hint', role: 'status' }, t('loading')),
          failures.length > 0 && h('div', { className: 'mb-history-errors', role: 'alert' }, failures.map(({ target, error }) =>
            h('p', { key: target.projectKey }, t('backup.history.loadFailed', { scope: shortName(target), error })))),
          rows.length > 0 ? h('ul', { className: 'dpm-backup-list' }, rows.slice(0, limit).map(row)) :
            !loading && !failures.length && h('p', { className: 'mb-snapshot-empty' }, backupIcon('history', 16),
              t(plan ? 'backup.schedule.noHistory' : filter ? 'backup.noSnapshots' : 'backup.history.empty')),
          rows.length > limit && h('div', { className: 'mb-history-pages' }, h('button', { type: 'button', className: 'mb-button',
            onClick: () => setLimit(previous => previous + pageSize) }, t('records.showMore', { count: Math.min(pageSize, rows.length - limit) })))),
        dialog ? showDialog() : h(BackupFeedback, { task }))
    }
    // Base64 is an RPC transport encoding. The downloaded file stores the original encrypted bytes.
    function downloadBackup(file) {
      const decoded = atob(file)
      const bytes = new Uint8Array(decoded.length)
      for (let i = 0; i < decoded.length; i++) bytes[i] = decoded.charCodeAt(i)
      const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }))
      const anchor = document.createElement('a')
      try {
        anchor.href = url
        anchor.download = 'memory-bond-' + new Date().toISOString().replace(/[:.]/g, '-') + '.bondbackup'
        document.body.append(anchor)
        anchor.click()
      } finally {
        anchor.remove()
        setTimeout(() => URL.revokeObjectURL(url), 1000)
      }
      return anchor.download
    }
    async function encodeBackup(file) {
      if (!file.size || file.size > 16 * 1024 * 1024) throw Error('backup_file_size')
      const bytes = new Uint8Array(await file.arrayBuffer())
      const encoded = []
      // Whole groups of three bytes allow concatenating the independently encoded chunks.
      for (let offset = 0; offset < bytes.length; offset += 24576)
        encoded.push(btoa(String.fromCharCode(...bytes.subarray(offset, offset + 24576))))
      return encoded.join('')
    }
    function BackupExport({ settings, targets }) {
      const [selection, setSelection] = useState([])
      const [password, setPassword] = useState('')
      const [repeat, setRepeat] = useState('')
      const [reveal, setReveal] = useState(false)
      const [saved, setSaved] = useState('')
      const [checkedPassword, setCheckedPassword] = useState(false)
      const [checkedRepeat, setCheckedRepeat] = useState(false)
      const task = useBackupTask()
      const passwordId = React.useId()
      const projects = targets.filter(v => v.projectKey !== personalProject.projectKey)
      const globalTarget = targets.find(v => v.projectKey === personalProject.projectKey)
      const scopes = globalTarget ? [globalTarget, ...projects] : projects
      const writable = scopes.filter(p => !p.readOnly)
      const allSelected = writable.length > 0 && writable.every(p => selection.includes(p.projectKey))
      const chosen = targets.filter(v => !v.readOnly && selection.includes(v.projectKey))
      const validPassword = password.trim().length >= 8 && new TextEncoder().encode(password).length <= 1024
      const invalidPassword = checkedPassword && !!password && !validPassword
      const mismatch = checkedRepeat && !!repeat && password !== repeat
      const canDownload = chosen.length > 0 && validPassword && repeat === password
      function update(f) { setSaved(''); task.resetError(); f() }
      function selectScope(key, selected) {
        update(() => setSelection(previous => selected ? [...new Set([...previous, key])] : previous.filter(k => k !== key)))
      }
      function submit(e) {
        e.preventDefault()
        if (!canDownload || task.busy) return
        task.run(signal => settings.call('portable-export', { targets: chosen.map(backupTarget), password }, signal), result => {
          const name = downloadBackup(result.file)
          setPassword(''); setRepeat(''); setReveal(false)
          setCheckedPassword(false); setCheckedRepeat(false); setSaved(name)
        })
      }
      return h('form', { onSubmit: submit, className: 'mb-export' },
        h('style', null, backupLocalCss),
        h('section', { className: 'mb-section', 'aria-label': t('backup.exportScopes') },
          h('div', { className: 'mb-project-head' }, h('h4', { className: 'mb-title' }, t('backup.exportScopes')),
            writable.length > 1 && h('button', { type: 'button', className: 'mb-button', disabled: task.busy, onClick: () => {
              update(() => setSelection(allSelected ? [] : writable.map(v => v.projectKey)))
            } }, t(allSelected ? 'backup.export.clearScopes' : 'backup.export.allScopes'))),
          h('div', { className: 'mb-project-list' }, scopes.map(target => {
            const global = target.projectKey === personalProject.projectKey
            const selected = selection.includes(target.projectKey)
            return h('label', { key: target.projectKey, className: 'mb-project-option', 'data-checked': selected, 'data-disabled': target.readOnly },
              h('span', { className: 'mb-iconbox' }, backupIcon(global ? 'user' : 'folder', 17)),
              h('span', { className: 'mb-project-copy' }, h('strong', null, global ? t('scope.global') : folderName(target.root)),
                h('span', { className: 'mb-hint' }, global ? t('backup.export.globalHint') : target.root,
                  target.readOnly && ' · ', target.readOnly && t('scope.readOnly'))),
              h('input', { type: 'checkbox', 'aria-label': targetName(target), disabled: target.readOnly || task.busy, checked: selected,
                onChange: e => selectScope(target.projectKey, e.target.checked) }))
          })),
          !projects.length && h('p', { className: 'mb-hint' }, t('backup.export.noProjects'))),
        h('section', { className: 'mb-section', 'aria-label': t('backup.export.encryption') },
          h('div', { className: 'mb-password-head' }, h('h4', { className: 'mb-title' }, t('backup.export.encryption')),
            h('button', { type: 'button', className: 'mb-button', disabled: task.busy, 'aria-pressed': reveal,
              onClick: () => setReveal(v => !v) }, backupIcon(reveal ? 'eye-off' : 'eye', 15), t(reveal ? 'backup.export.hide' : 'backup.export.show'))),
          h('div', { className: 'mb-password-grid' },
            h('label', null, t('backup.newPassword'), h('input', { type: reveal ? 'text' : 'password', autoComplete: 'new-password',
              spellCheck: false, autoCapitalize: 'none', disabled: task.busy, required: true, value: password,
              'aria-invalid': invalidPassword, 'aria-describedby': invalidPassword ? passwordId + '-policy' : undefined,
              onBlur: () => setCheckedPassword(true), onChange: e => update(() => setPassword(e.target.value)) })),
            h('label', null, t('backup.repeatPassword'), h('input', { type: reveal ? 'text' : 'password', autoComplete: 'new-password',
              spellCheck: false, autoCapitalize: 'none', disabled: task.busy, required: true, value: repeat,
              'aria-invalid': mismatch, 'aria-describedby': mismatch ? passwordId + '-mismatch' : undefined,
              onBlur: () => setCheckedRepeat(true), onChange: e => update(() => setRepeat(e.target.value)) }))),
          invalidPassword && h('p', { id: passwordId + '-policy', className: 'mb-hint' }, t('backup.passwordLength')),
          mismatch && h('p', { id: passwordId + '-mismatch', role: 'alert' }, t('backup.passwordMismatch'))),
        h('div', { className: 'mb-footer' }, h('span', { className: 'mb-selected-count', 'aria-live': 'polite' },
          chosen.length ? t('backup.export.selected', { count: chosen.length }) : t('backup.export.chooseFirst')),
          h('button', { className: 'mb-button mb-primary', type: 'submit', disabled: task.busy || !canDownload }, backupIcon('download', 16), t('backup.download'))),
        saved && h('div', { className: 'mb-status', 'data-tone': 'good', role: 'status' }, backupIcon('check', 16),
          h('div', { className: 'mb-export-success' }, h('span', null, t('backup.downloaded')), h('span', { className: 'mb-hint' }, saved))),
        h(BackupFeedback, { task }))
    }
    function ImportCounts({ counts }) {
      const keys = ['added','updated','removed','clearedQuotes','conflicts','needsReview','existing','skipped']
      const visible = keys.filter(key => counts[key])
      return h('p', { className: 'mb-summary-count' }, (visible.length ? visible : ['added']).map(key =>
        h('span', { key, 'data-kind': key }, t('backup.count.' + key, { count: counts[key] || 0 }))))
    }
    const importStyles = `
      .mb-import{min-width:0}
      .mb-import .mb-flow{display:flex;align-items:center;gap:6px;flex-wrap:wrap;list-style:none;padding:0;margin:0}
      .mb-import .mb-flow li{display:flex;align-items:center;gap:6px;font-size:12px;line-height:1.45;color:var(--mb-muted)}
      .mb-import .mb-flow li[aria-current=step]{color:var(--dpm-primary);font-weight:600}
      .mb-import .mb-flow li:not(:last-child)::after{content:"";display:block;width:14px;height:1px;background:var(--dpm-line)}
      .mb-import .mb-drop{display:flex;align-items:center;gap:12px;position:relative;min-width:0;padding:16px;
        border:1px dashed var(--dpm-line);border-radius:var(--dpm-radius-sm);cursor:pointer}
      .mb-import .mb-drop[data-selected=true]{border-style:solid}
      @media (hover:hover){.mb-import .mb-drop:hover:has(input:enabled){background:var(--dpm-soft)}}
      .mb-import .mb-drop[data-drag=true]{background:var(--dpm-soft);border-color:var(--mb-muted)}
      .mb-import .mb-drop:has(input:focus-visible){outline:1px solid var(--dpm-ink);outline-offset:2px}
      .mb-import .mb-drop input{position:absolute;inset:0;width:100%;height:100%;margin:0;opacity:0;cursor:pointer}
      .mb-import .mb-drop-main{flex:1;min-width:0;overflow-wrap:anywhere}
      .mb-import .mb-drop-main strong,.mb-import .mb-drop-main small{display:block}
      .mb-import .mb-drop-main strong{font-size:13px;font-weight:550}
      .mb-import .mb-drop-action{color:var(--dpm-ink);font-size:12px;text-decoration:underline;text-underline-offset:3px}
      .mb-import .mb-fileline{display:flex;gap:7px;align-items:center;flex-wrap:wrap;color:var(--mb-muted);font-size:12px}
      .mb-import .mb-fileline span{overflow-wrap:anywhere}
      .mb-import .mb-fileline svg{flex:none}
      .mb-import .mb-match-list{border-block:var(--dpm-divider)}
      .mb-import .mb-column-labels,.mb-import .mb-match-row{display:grid;grid-template-columns:minmax(0,.8fr) minmax(0,1.45fr);column-gap:16px;padding-inline:4px}
      .mb-import .mb-column-labels{padding-block:6px;font-size:12px;color:var(--mb-muted);border-bottom:var(--dpm-divider)}
      .mb-import .mb-match-row{align-items:center;row-gap:8px;padding-block:11px}
      .mb-import .mb-match-row+.mb-match-row{border-top:var(--dpm-divider)}
      .mb-import .mb-source-name{display:flex;align-items:center;gap:7px;min-width:0;color:var(--dpm-ink);font-size:13px;font-weight:550}
      .mb-import .mb-source-name svg{flex:none;color:var(--mb-muted)}
      .mb-import .mb-source-name span,.mb-import .mb-path{overflow-wrap:anywhere;min-width:0}
      .mb-import .mb-match-destination{display:grid;gap:5px;min-width:0}
      .mb-import .mb-match-destination select{display:block;width:100%;min-width:0;text-overflow:ellipsis}
      .mb-import .mb-target-path{display:block;direction:rtl;text-align:left;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      .mb-import .mb-meta-row{display:flex;align-items:center;gap:4px 8px;flex-wrap:wrap}
      .mb-import .mb-summary-count{font-size:13px;color:var(--dpm-ink);font-variant-numeric:tabular-nums}
      .mb-import .mb-summary-count span{display:inline-block;white-space:nowrap}
      .mb-import .mb-summary-count span:not(:last-child)::after{content:"·";padding:0 6px;color:var(--mb-muted)}
      .mb-import .mb-summary-count span[data-kind=conflicts],.mb-import .mb-summary-count span[data-kind=removed]{font-weight:600}
      .mb-import .mb-diff{grid-column:1/-1;display:grid;gap:12px;min-width:0;padding-top:5px}
      .mb-import .mb-diff-pair{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}
      .mb-import .mb-version{display:grid;align-content:start;gap:3px;min-width:0;padding-inline-start:9px;border-inline-start:2px solid var(--dpm-line)}
      .mb-import .mb-version[data-chosen=true]{border-color:var(--mb-muted)}
      .mb-import .mb-version p{font-size:13px;white-space:pre-wrap;overflow-wrap:anywhere}
      .mb-import .mb-diff-choices{display:flex;gap:2px 14px;flex-wrap:wrap;border:0;padding:0;margin:7px 0 0}
      .mb-import .mb-diff-choices label{display:inline-flex;align-items:center;gap:5px;min-height:28px;cursor:pointer;font-size:12px}
      .mb-import .mb-diff-choices input{margin:0;accent-color:var(--dpm-primary)}
      .mb-import .mb-stage-title{margin:0;color:var(--dpm-ink);font-size:14px;line-height:22px;font-weight:600}
      .mb-import .mb-stage-title:focus{outline:none}
      .mb-import .mb-import-password{display:flex;align-items:stretch;gap:6px;max-width:32em}
      .mb-import .mb-import-password input{flex:1;min-width:0}
      .mb-import .mb-step-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
      @container (max-width:520px){.mb-import .mb-match-row,.mb-import .mb-diff-pair{grid-template-columns:minmax(0,1fr)}.mb-import .mb-column-labels{display:none}}
      @container (max-width:340px){.mb-import .mb-drop{gap:8px;padding:13px 9px}.mb-import .mb-flow{gap:3px}.mb-import .mb-flow li:not(:last-child)::after{width:6px}}
    `
    // Use the same distinguishing path suffix in memory settings and backup pickers.
    function directoryLabels(roots) {
      const suffixes = new Map()
      const counts = new Map()
      for (const root of roots) {
        if (!root) continue
        const segments = root.split(/[/\\]/).filter(Boolean)
        const parts = segments.map((_, index) => segments.slice(index).join('/')).reverse()
        for (const part of parts) counts.set(part, (counts.get(part) || 0) + 1)
        suffixes.set(root, parts)
      }
      return new Map(Array.from(suffixes, ([root, parts]) => [root, parts.find(label => counts.get(label) === 1) || root]))
    }
    function backupSourceName(project) {
      return project.projectId === personalProject.projectKey ? t('scope.global') : project.name
    }
    function backupPath(path) {
      return h('span', { className:'mb-target-path mb-hint', title:path }, h('bdi', {dir:'ltr'}, path))
    }
    function ConflictChoice({ detail, selection, busy, choose }) {
      const name = React.useId()
      return h('li', null,
        h('div', { className: 'mb-diff-pair' }, ['local', 'incoming'].map(side => h('div', { key:side, className: 'mb-version', 'data-chosen':selection === side },
          h('strong', { className: 'mb-caption' }, t(side === 'local' ? 'backup.localWording' : 'backup.incomingWording')),
          h('p', null, detail[side])))),
        detail.resolvable ? h('fieldset', { className:'mb-diff-choices', disabled:busy, 'aria-label':t('backup.resolve') },
          [['','backup.skip'],['local','backup.keepLocal'],['incoming','backup.useIncoming']].map(([value,key]) =>
            h('label', {key}, h('input', { type:'radio', name, checked:selection === value, value, onChange:() => choose(value) }), t(key)))) :
          h('p', {className:'mb-hint'}, t('backup.cannotMerge')))
    }
    function BackupImport({ settings, targets }) {
      const task = useBackupTask()
      const [file, setFile] = useState(null)
      const [password, setPassword] = useState('')
      const [reveal, setReveal] = useState(false)
      const [dragging, setDragging] = useState(false)
      const [fileError, setFileError] = useState('')
      const [opened, setOpened] = useState(null)
      const [mapped, setMapped] = useState({})
      const [explicit, setExplicit] = useState({})
      const [preview, setPreview] = useState(null)
      const [finished, setFinished] = useState(null)
      const [resolutions, setResolutions] = useState({})
      const [dirty, setDirty] = useState(false)
      const available = targets.filter(target => !target.readOnly)
      const byKey = new Map(available.map(v => [v.projectKey, v]))
      const folderLabels = React.useMemo(() => directoryLabels(targets.map(target => target.root)), [targets])
      const selected = (opened?.projects || []).filter(p => byKey.has(mapped[p.projectId]))
      const stage = finished ? 3 : preview ? 2 : opened ? 1 : 0
      const title = React.useRef(null)
      const passField = React.useRef(null)
      const previousStage = React.useRef(stage)
      useEffect(() => {
        if (previousStage.current !== stage && title.current?.offsetParent) title.current.focus()
        previousStage.current = stage
      }, [stage])
      useEffect(() => {
        if (file && passField.current?.offsetParent) passField.current.focus()
      }, [file])
      function reset(keepFile = false) {
        if (!keepFile) setFile(null)
        setPassword(''); setFileError(''); setReveal(false); setOpened(null); setMapped({}); setExplicit({})
        setPreview(null); setFinished(null); setDirty(false); setResolutions({}); task.resetError()
      }
      function chooseFile(files) {
        if (!files?.length || task.busy) return
        setPassword(''); setReveal(false); task.resetError()
        const f = files[0]
        if (files.length !== 1 || !f.size || f.size > 16 * 1024 * 1024) {
          setFile(null); setFileError(t(files.length !== 1 ? 'backup.import.oneFile' : 'backup.import.fileSize')); return
        }
        setFileError(''); setFile(f)
      }
      function inspect(e) {
        e.preventDefault()
        if (!file || !password || !available.length) return
        task.run(async signal => settings.call('portable-inspect', { password, file: await encodeBackup(file), targets: available.map(backupTarget) }, signal), result => {
          const defaults = {}, occurrences = new Map()
          for (const p of result.projects) if (p.candidates.length === 1)
            occurrences.set(p.candidates[0], (occurrences.get(p.candidates[0]) || 0) + 1)
          for (const p of result.projects) {
            const [candidate] = p.candidates
            if (['bound','suggested'].includes(p.kind) && p.candidates.length === 1 && occurrences.get(candidate) === 1 && byKey.has(candidate))
              defaults[p.projectId] = candidate
          }
          setOpened(result); setMapped(defaults); setPassword(''); setReveal(false)
        })
      }
      function refreshPreview(next = resolutions) {
        if (!selected.length || task.busy) return
        const selections = selected.map(p => ({ projectId:p.projectId, target:backupTarget(byKey.get(mapped[p.projectId])),
          ...(next[p.projectId] && { resolutions:next[p.projectId] }) }))
        task.run(signal => settings.call('portable-preview', { token:opened.token, selections }, signal), updated => {
          setPreview(updated); setDirty(false)
        })
      }
      function chooseResolution(projectId, memoryId, decision) {
        if (task.busy) return
        const choices = { ...resolutions[projectId] }
        if (decision) choices[memoryId] = decision
        else delete choices[memoryId]
        const next = { ...resolutions, [projectId]:choices }
        setResolutions(next); setDirty(true); refreshPreview(next)
      }
      function back() { setPreview(null); setDirty(false); setResolutions({}); task.resetError() }
      function assign(p, value) {
        setMapped(prev => ({ ...prev,[p.projectId]:value }))
        setExplicit(prev => ({ ...prev,[p.projectId]:true })); task.resetError()
      }
      const button = (key, click, icon, primary = false, disabled = false) =>
        h('button', { type:'button', onClick:click, disabled:disabled || task.busy, className:primary ? 'mb-button mb-primary' : 'mb-button' },
          icon && backupIcon(icon, 15), t('backup.' + key))
      const heading = key => h('h4', { className:'mb-stage-title', ref:title, tabIndex:-1 }, t(key))
      const fileLine = () => h('div', { className:'mb-fileline' }, backupIcon('file', 15),
        h('span',null,file.name), h('span',null,backupDate(opened.createdAt)))
      const feedback = h(BackupFeedback, { task })
      function fileForm() {
        const size = file && (file.size < 1048576 ? Math.max(1,Math.ceil(file.size/1024)) + ' KiB' : (file.size/1048576).toFixed(1) + ' MiB')
        return h('form', { className:'mb-section', onSubmit:inspect },
          heading('backup.import.fileTitle'),
          h('label', {className:'mb-drop', 'data-selected':Boolean(file), 'data-drag':dragging, onDragOver:e=>{e.preventDefault(); if (!task.busy) setDragging(true)},
            onDragLeave:e=>{if (!(e.relatedTarget instanceof Node) || !e.currentTarget.contains(e.relatedTarget)) setDragging(false)},
            onDrop:e=>{e.preventDefault(); setDragging(false); chooseFile(e.dataTransfer.files)}},
            h('input', {type:'file', 'aria-label':t('backup.file'), 'aria-invalid':!!fileError,
              'aria-describedby':fileError ? passId+'-file-error' : undefined, disabled:task.busy, accept:'.bondbackup,application/octet-stream',
              onChange:e=>{chooseFile(e.target.files); e.target.value=''}}),
            h('span', {className:'mb-iconbox'},backupIcon(file?'file':'upload',22)),
            h('span', {className:'mb-drop-main'},h('strong',null,file ? file.name : t('backup.import.drop')),
              h('small',{className:'mb-hint'},file ? size : t('backup.import.fileHint'))),
            h('span',{className:'mb-drop-action'}, t(file?'backup.import.changeFile':'backup.import.browse'))),
          fileError && h('p',{id:passId+'-file-error',role:'alert'},fileError),
          file && h('div',{className:'mb-field'}, h('label',{htmlFor:passId},t('backup.password')),
            h('div',{className:'mb-import-password'},h('input',{ref:passField,id:passId,type:reveal?'text':'password',value:password,
              autoComplete:'off',required:true,disabled:task.busy,onChange:e=>{setPassword(e.target.value);task.resetError()}}),
            h('button',{type:'button',className:'mb-button',disabled:task.busy,'aria-label':t(reveal?'backup.import.hidePassword':'backup.import.showPassword'),
              onClick:()=>setReveal(!reveal)},backupIcon(reveal?'eye-off':'eye',16)))),
          !available.length && h('p',{className:'mb-hint'},t('backup.availableFolders')), feedback,
          h('div',{className:'mb-footer'},h('button',{type:'submit',className:'mb-button mb-primary',disabled:task.busy || !file || !password || !available.length},
            backupIcon('lock',15), t('backup.open'))))
      }
      const passId = React.useId()
      function mapProjects() {
        return h('div',{className:'mb-section'},heading('backup.chooseDestinations'),fileLine(),
          h('div',{className:'mb-match-list'},h('div',{className:'mb-column-labels','aria-hidden':true},
            h('span',null,t('backup.import.source')),h('span',null,t('backup.import.destination'))),
          h('ul',null,opened.projects.map(p=>{
            const value = mapped[p.projectId] || ''
            const allowed = p.kind === 'bound' ? p.candidates : p.available
            const options = available.filter(target => allowed.includes(target.projectKey))
            const candidate = key => p.candidates.includes(key)
            options.sort((a,b)=>Number(candidate(b.projectKey))-Number(candidate(a.projectKey)))
            const statusKey = explicit[p.projectId] ? (value?'backup.import.manual':'backup.skip') :
              !options.length ? 'backup.import.noMatch' : 'backup.kind.'+p.kind
            return h('li',{key:p.projectId,className:'mb-match-row'},
              h('div',null,h('div',{className:'mb-source-name'},backupIcon(p.projectId===personalProject.projectKey?'user':'folder',16),h('span',null,backupSourceName(p))),
                h('div',{className:'mb-hint'},t('backup.nEntries',{count:p.count}))),
              h('div',{className:'mb-match-destination'},h('div',{className:'mb-meta-row'},
                h('span',{className:'mb-status','data-tone':value?'good':!explicit[p.projectId] && p.kind==='ambiguous'?'warning':undefined},t(statusKey))),
                h('select',{value,title:byKey.get(value)?.root,disabled:task.busy || !options.length,'aria-label':t('backup.destination',{name:backupSourceName(p)}),onChange:e=>assign(p,e.target.value)},
                  h('option',{value:''},t('backup.skip')),options.map(target=>h('option',{key:target.projectKey,value:target.projectKey,
                    title:targetName(target),disabled:value!==target.projectKey && Object.values(mapped).includes(target.projectKey)},(folderLabels.get(target.root) || targetName(target)) + (candidate(target.projectKey) && p.kind !== 'bound' ? ' · ' + t('backup.candidate') : '')))),
                byKey.get(value)?.root && backupPath(byKey.get(value).root)))}))),
          h('p',{className:'mb-hint'},t('backup.availableFolders')),feedback,
          h('div',{className:'mb-footer'},h('span',{className:'mb-hint','aria-live':'polite'},t('backup.selected',{count:selected.length,skipped:opened.projects.length-selected.length})),
            h('div',{className:'mb-step-actions'},button('import.backToFile',()=>reset(true),'back'),button('preview',()=>refreshPreview(),null,true,!selected.length))))
      }
      function changeRows(rows, editable) {
        return h('ul',{className:'mb-match-list dpm-backup-list'},rows.map(item=>{
          const p=opened.projects.find(p=>p.projectId===item.projectId)
          return h('li',{key:item.projectId,className:'mb-match-row'},h('div',null,
            h('div',{className:'mb-source-name'},backupIcon(item.error?'alert':p.projectId===personalProject.projectKey?'user':'folder',16),h('span',null,backupSourceName(p))),
            byKey.get(mapped[p.projectId]).root && backupPath(byKey.get(mapped[p.projectId]).root)),
            item.error ? h('p',{role:'alert'},uiError(Error(item.error))) : h(ImportCounts,{counts:item}),
            editable && item.conflictDetails?.length>0 && h('ul',{className:'mb-diff'},
              item.conflictDetails.map(detail=>h(ConflictChoice,{key:detail.id,detail,busy:task.busy,
                selection:resolutions[p.projectId]?.[detail.id] || '',choose:d=>chooseResolution(p.projectId,detail.id,d)}))))
        }))
      }
      function confirmChanges() {
        function applyPreview() {
          task.run(async signal => {
            try {
              return await settings.call('portable-apply', { token: opened.token, preview: preview.preview }, signal)
            } catch (cause) {
              if (!signal.aborted) setDirty(true)
              throw cause
            }
          }, setFinished)
        }
        return h('div',{className:'mb-section'},heading('backup.changes'),fileLine(),changeRows(preview.projects,true),feedback,
          h('div',{className:'mb-footer'},button('back',back,'back'),dirty ?
            button('refreshPreview',()=>refreshPreview(),'refresh',true) :
            button('apply',applyPreview,'check',true)),
          task.error && button('reopen',()=>reset(true),'file'))
      }
      function result() {
        const failures=finished.projects.filter(p=>p.error).length
        return h('div',{className:'mb-section'},heading('backup.result'),
          h('div',{className:'mb-meta-row'},backupIcon(failures?'alert':'check',17),h('span',{role:'status'},
            t(failures?'backup.import.partial':'backup.import.completed',{count:finished.projects.length-failures,total:finished.projects.length}))),
          changeRows(finished.projects,false),h('div',{className:'mb-footer'},
            button(failures?'reopen':'another',()=>reset(!!failures),'file')))
      }
      return h('div',{className:'mb-section mb-import'},h('style',null,importStyles),
        h('ol',{className:'mb-flow','aria-label':t('backup.import.progress')},['file','match','review'].map((key,i)=>
          h('li',{key,'aria-current':i===stage?'step':undefined},
            i<stage ? backupIcon('check',13) : null,t('backup.import.step.'+key)))),
        stage===0 ? fileForm() : stage===1 ? mapProjects() : stage===2 ? confirmChanges() : result())
    }
    const backupModes = ['local', 'export', 'import']
    function BackupWorkspace({ settings, choices, controllerFor, headingId }) {
      const live = useSyncExternalStore(settings.subscribe, settings.getSnapshot)
      const [mode, setMode] = useState('local')
      const [visited, setVisited] = useState(['local'])
      const [retry, setRetry] = useState(0)
      const directory = useDirectory(choices, controllerFor, retry)
      const groupId = React.useId()
      const workspace = React.useRef(null)
      useEffect(() => {
        const node = workspace.current
        // Electron can keep :focus-visible on a select after the user clicks an option.
        // Listen on the document so tabbing back into the panel restores the keyboard ring.
        const keyboard = () => node.removeAttribute('data-pointer')
        node.ownerDocument.addEventListener('keydown', keyboard, true)
        return () => node.ownerDocument.removeEventListener('keydown', keyboard, true)
      }, [])
      const targets = new Map()
      for (const [sessionId, context] of directory?.contexts || []) {
        if (!context?.projectKey || !context.root) continue
        const readOnly = live.readOnly || context.readOnly
        if (!targets.has(context.projectKey) || targets.get(context.projectKey).readOnly && !readOnly)
          targets.set(context.projectKey, { sessionId, ...context, readOnly })
      }
      const projects = [...targets.values()].sort((a,b) => a.root.localeCompare(b.root))
      const personal = { ...personalProject, readOnly:live.readOnly }
      projects.push(personal)
      const active = choices.find(s => s.retainedBy?.mainView) || choices[0]
      const activeKey = directory?.contexts.get(active?.id)?.projectKey
      const currentTarget = targets.get(activeKey) || personal
      const catalog = JSON.stringify(projects.map(p => [p.sessionId, p.projectKey, p.root, p.readOnly]))
      function changeMode(key) {
        setVisited(prev => prev.includes(key) ? prev : [...prev, key])
        setMode(key)
      }
      function tabKey(e, index) {
        const last = backupModes.length - 1
        const next = {ArrowLeft:(index + last) % backupModes.length, ArrowRight:(index + 1) % backupModes.length,
          Home:0, End:last}[e.key]
        if (next === undefined) return
        e.preventDefault()
        const key = backupModes[next]
        changeMode(key)
        document.getElementById(groupId + key)?.focus()
      }
      function content(key) {
        if (!live.ready) return h('p', {role:'status'}, live.error || t('loading'))
        if (!directory) return h('p', {className:'mb-hint', role:'status'}, t('loading'))
        if (key === 'export') return h(BackupExport, {key:catalog, settings, targets:projects})
        if (key === 'import') return h(BackupImport, {key:catalog, settings, targets:projects})
        return h(LocalSnapshots, {key:catalog, settings, targets:projects, currentTarget, visible:mode === 'local', snapshotVersion:live.snapshotVersion, scheduleVersion:live.scheduleVersion})
      }
      return h('section', {className:'dpm-backup', ref:workspace, 'aria-labelledby':headingId,
        onPointerDownCapture:e => e.currentTarget.setAttribute('data-pointer','')},
        h('div', {className:'mb-workspace'},
          h('div', {className:'mb-modes', role:'tablist', 'aria-label':t('backup.mode')}, backupModes.map((key,i) =>
            h('button', {key,type:'button',className:'mb-mode',role:'tab', id:groupId+key, 'aria-controls':groupId+key+'panel',
              'aria-selected':mode===key, tabIndex:mode===key?0:-1, onKeyDown:e=>tabKey(e,i), onClick:()=>changeMode(key)},
              backupIcon({local:'history', export:'upload', import:'download'}[key], 15), h('span', null, t('backup.mode.'+key))))),
          directory?.incomplete && h('p', {role:'alert'}, t('scope.incomplete'), ' ',backupButton('refresh',()=>setRetry(i=>i+1))),
          backupModes.map(key=>h('div',{key,id:groupId+key+'panel',role:'tabpanel','aria-labelledby':groupId+key,
            hidden:key!==mode},visited.includes(key) && content(key)))))
    }
    function MemorySettings({ useSessions, controllerFor, settings, close }) {
      const list = useSessions(state => state)
      const [reviewTarget] = useState(() => requestedReview)
      useEffect(() => { requestedReview = undefined }, [])
      const page = React.useRef(null)
      const [backupsOpen, openBackups] = useState(false)
      const launcher = React.useRef(null)
      const headingId = React.useId()
      const title = React.useRef(null)
      const restoreFocus = React.useRef(false)
      React.useLayoutEffect(() => {
        if (backupsOpen) title.current?.focus()
        else if (restoreFocus.current) {
          restoreFocus.current = false
          launcher.current?.focus()
        }
      }, [backupsOpen])
      useEffect(() => {
        const dialog = page.current.closest('[role="dialog"]')
        function focusSearch(event) {
          if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'k') return
          const input = page.current.querySelector('.dpm-search:not(:disabled)')
          if (!input?.getClientRects().length) return
          event.preventDefault()
          input.focus()
          input.select()
        }
        dialog?.addEventListener('keydown', focusSearch)
        return () => dialog?.removeEventListener('keydown', focusSearch)
      }, [])
      const choices = list.ids.map(id => list.byId[id])
        .filter(session => session && session.origin !== 'subagent')
        .sort((a, b) => b.updatedAt - a.updatedAt)
      return h('div', { className: 'dpm-settings', ref: page },
        h('style', null, managerCss),
        h('div', { className: 'dpm-manager' },
          h('div', {className:'dpm-settings-group', 'data-page':backupsOpen ? 'backup' : 'memory'},
            backupsOpen && h('header', {className:'dpm-settings-head'},
              h('button', {type:'button', 'aria-label':t('backup.shell.back'),
                onClick:()=>{ restoreFocus.current = true; openBackups(false) }}, t('settings.group')),
              backupIcon('chevron', 13),
              h('h2', {id:headingId, ref:title, tabIndex:-1}, t('backup.title'))),
            h('div', {hidden:backupsOpen}, h(ProfilePreferences, {ctl:settings},
              h(SettingRow, {key:'backup', as:'button', type:'button', rowRef:launcher,
                title:t('backup.title'), description:t('backup.shell.intro'), descriptionId:headingId+'-description',
                'aria-label':t('backup.title'), 'aria-describedby':headingId+'-description',
                onClick:()=>openBackups(true)}, backupIcon('chevron', 16)))),
            backupsOpen && h(BackupWorkspace, {settings, choices, controllerFor, headingId})),
          h('div', {hidden:backupsOpen},
            h('section', { className: 'dpm-pane', 'aria-label': t('records') }, choices.length ?
              h(CloseSettings.Provider, { value: close }, h(ScopeBrowser, { choices, controllerFor, reviewTarget }))
              : h('p', { className: 'dpm-muted', role: 'status' }, list.phase === 'pending'
                ? t('sessions.loading') : t('sessions.empty'))))))
    }
    function MemoryBondLogo({ size }) {
      const crossing = React.useId()
      // Match the packaged memory-icon.svg while inheriting the menu text color.
      return h('svg', { width: size, height: size, viewBox: '0 0 128 128', 'aria-hidden': true, focusable: false },
        h('defs', null, h('mask', { id: crossing, maskUnits: 'userSpaceOnUse', x: 0, y: 0, width: 128, height: 128 },
          h('rect', { width: 128, height: 128, fill: 'white' }),
          h('path', { d: 'M58 68.67 70 51.33', fill: 'none', stroke: 'black', strokeWidth: 16 }))),
        h('g', { mask: 'url(#' + crossing + ')' },
          h('path', { d: 'M21.7 81.4v14.1q0 .8.7.3l17.4-12.3z M106.3 81.4v14.1q0 .8-.7.3L88.2 83.5z', fill: 'currentColor' }),
          h('path', { d: 'M64 60 54 45.6Q49.5 39 41.2 39H28.5C18.5 39 12 46 12 56v8c0 10 6.7 17 17 17h12.2c6.2 0 9.7-2.5 13.8-8l18-26c4.1-5.5 7.6-8 13.8-8H99c10.3 0 17 7 17 17v8c0 10-6.5 17-16.5 17H86.8q-8.3 0-12.8-6.6L64 60Z',
            fill: 'none', stroke: 'currentColor', strokeWidth: 11.5, strokeLinejoin: 'round' })),
        h('path', { d: 'M55 73 73 47', fill: 'none', stroke: 'currentColor', strokeWidth: 11.5 }))
    }
    const sessions = new Map()
    const settings = controller(ctx.connection)
    // A session shares one live projection across its hint and turn receipts.
    // DSH may retain the injected binding after its component unmounts.
    function controllerFor(sessionId) {
      let ctl = sessions.get(sessionId)?.deref()
      if (!ctl) {
        for (const [key, ref] of sessions) if (!ref.deref()) sessions.delete(key)
        ctl = controller(ctx.connection, sessionId)
        sessions.set(sessionId, new WeakRef(ctl))
      }
      return ctl
    }
    registerAnswerCitations(ctx, t, controllerFor, openSource, sourceLinkState, subscribeSourceLinks)
    const inject = sessionId => ({ ctl: controllerFor(sessionId), sessionId })
    ctx.inject(['contextMenus', 'conversation'], host =>
      registerHandoffs(host, React, controllerFor, t, uiError, sourceLinkState, subscribeSourceLinks, backupIcon, MemoryBondLogo, ActionDialog, handoffStyles))
    for (const [name, id, component] of [
      ['conversation.chat.turnTail', 'dsh-memory-bond/review', Tail],
      ['conversation.session.header.utilities', 'dsh-memory-bond/inbox', Inbox],
    ]) ctx.slots.inject(name, () => ctx.slots.register({ name, id, inject, locale: section }, component))
    ctx.slots.inject('settings.section', () => ctx.slots.register({
      name: 'settings.section', id: section, order: 30, label: () => t('nav'), locale: section,
      inject: () => ({ controllerFor, settings }),
    }, MemorySettings))
    ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
      name: 'settings.section.icon', id: section,
    }, MemoryBondLogo))
  }
}
